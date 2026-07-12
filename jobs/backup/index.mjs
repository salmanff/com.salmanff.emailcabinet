/**
 * jobs/backup/index.mjs — Background backup job for Mail Cabinet.
 *
 * Runs server-side (headless). `freezr` is the full client API (query/create/upload/
 * connections.mail/…). This file is SELF-CONTAINED on purpose: a job is bundled/zipped
 * on its own, so it cannot import the app's browser modules (sync.js / eml.js). The
 * archive logic below mirrors sync.js, with two headless adaptations:
 *   1. No browser `File` — `freezr.upload` is given a `Blob` (getAttachment returns one,
 *      and we wrap the EML text in a Blob too).
 *   2. No browser to redirect on auth failure — we DETECT token-expiry ourselves and
 *      record it on the account's sync_status instead of navigating.
 *
 * Cadence is adaptive (see handler): backfilling accounts process one batch + a new-mail
 * poll EVERY run; finished accounts only poll for new mail, throttled to ~daily. So a
 * single hourly cron behaves "hourly while backing up, daily once complete".
 */

// Poll an already-complete account for new mail at most this often (ms). On an hourly cron
// this makes finished accounts effectively "daily" while backfilling ones stay "hourly".
const NEW_CHECK_INTERVAL_MS = 20 * 60 * 60 * 1000 // ~20h (tolerates hourly-cron jitter)

const PREFS_ID = 'user_prefs'

// One concise line per run on the server console, so you can confirm the job fired
// (works locally and on a hosted install). Set false to silence completely.
const VERBOSE = true
const LOG = (...a) => { if (VERBOSE) console.log('📥[backup]', ...a) }

// ───────────────────────── resilient archiving (Part A) ─────────────────────────
// A single message can fail for two very different reasons: the MESSAGE is bad
// (malformed MIME, deleted server-side) or the CONNECTION is unhappy (Yahoo
// throttling, a dropped IMAP socket — far likelier on IMAP, which has no transport
// retry). We must never silently advance the cursor past unarchived mail. Strategy:
//   • INLINE_RETRIES    immediate retries absorb transient blips.
//   • a persistent failure QUEUE (sync_status.failed) re-tries survivors on later
//     runs up to MAX_ARCHIVE_RETRIES, so a skipped message is never lost to a gap.
//   • CONSECUTIVE_ABORT back-to-back failures ⇒ treat as connectivity: stop the run
//     WITHOUT advancing the cursor (the page/queue is retried intact next time).
const INLINE_RETRIES = 2
const MAX_ARCHIVE_RETRIES = 4
const CONSECUTIVE_ABORT = 3
const PAUSE_MSG = 'Backup paused after repeated fetch failures — will retry automatically next run.'

function errMsg (e) { return String((e && e.message) || e || 'unknown error').slice(0, 300) }

/** Archive one message, retrying transient errors inline. → {ok,result} | {reauth} | {failed,error} */
async function archiveWithRetry (freezr, accId, provider, meta, strip) {
  let lastErr
  for (let attempt = 0; attempt <= INLINE_RETRIES; attempt++) {
    try {
      const result = await archiveOne(freezr, accId, provider, meta, strip)
      return { ok: true, result }
    } catch (err) {
      if (isTokenExpired(err)) return { reauth: true }
      lastErr = err
    }
  }
  return { failed: true, error: errMsg(lastErr) }
}

/**
 * Archive a list of message metas (skipping ids in `existing`), accumulating counts and
 * remembering ids that fail so the caller can queue them for retry. Bails with `reauth`
 * on token expiry, or `aborted` after CONSECUTIVE_ABORT failures in a row (= connectivity).
 */
async function archiveMetaList (freezr, accId, provider, metas, strip, existing) {
  let archived = 0; let attCount = 0; let newestArchivedAt = 0; let consecutive = 0
  const newFailures = []
  for (const meta of metas) {
    if (existing && existing.has(meta.id)) continue
    const res = await archiveWithRetry(freezr, accId, provider, meta, strip)
    if (res.reauth) return { archived, attCount, newestArchivedAt, newFailures, reauth: true }
    if (res.ok) {
      archived++
      attCount += res.result.attachmentCount
      if (res.result.receivedAt > newestArchivedAt) newestArchivedAt = res.result.receivedAt
      consecutive = 0
    } else {
      newFailures.push(meta.id)
      if (++consecutive >= CONSECUTIVE_ABORT) {
        return { archived, attCount, newestArchivedAt, newFailures, aborted: true }
      }
    }
  }
  return { archived, attCount, newestArchivedAt, newFailures }
}

/**
 * Retry the persistent failure queue. Returns archived counts plus the NEW queue to
 * persist: successes dropped, survivors' attempt counts bumped, exhausted ones kept
 * (so they stay visible) but no longer retried.
 */
async function drainFailedQueue (freezr, accId, provider, strip, queue) {
  if (!Array.isArray(queue) || queue.length === 0) {
    return { archived: 0, attCount: 0, newestArchivedAt: 0, queue: Array.isArray(queue) ? queue : [] }
  }
  let archived = 0; let attCount = 0; let newestArchivedAt = 0; let consecutive = 0
  const existing = await findExistingMessageIds(freezr, queue.map(f => f.id))
  const next = []
  for (let i = 0; i < queue.length; i++) {
    const f = queue[i]
    const attempts = Number(f.attempts) || 0
    if (existing.has(f.id)) continue                                  // already archived → drop
    if (attempts >= MAX_ARCHIVE_RETRIES) { next.push(f); continue }   // gave up → keep visible
    const res = await archiveWithRetry(freezr, accId, provider, { id: f.id }, strip)
    if (res.reauth) return { archived, attCount, newestArchivedAt, queue, reauth: true } // keep queue intact
    if (res.ok) {
      archived++
      attCount += res.result.attachmentCount
      if (res.result.receivedAt > newestArchivedAt) newestArchivedAt = res.result.receivedAt
      consecutive = 0
    } else {
      if (++consecutive >= CONSECUTIVE_ABORT) {                       // connectivity, not the messages
        return { archived, attCount, newestArchivedAt, queue: next.concat(queue.slice(i)), aborted: true }
      }
      next.push({ id: f.id, attempts: attempts + 1, error: res.error })
    }
  }
  return { archived, attCount, newestArchivedAt, queue: next }
}

/** Append newly-failed ids to the queue (first failure = attempt 1; dedup by id). */
function addFailures (queue, ids) {
  const have = new Set((queue || []).map(f => f.id))
  const out = (queue || []).slice()
  for (const id of ids) if (!have.has(id)) out.push({ id, attempts: 1 })
  return out
}

// ───────────────────────── per-folder scopes (Part B) ──────────────────────────
// Gmail/Exchange expose a single cross-folder "all mail" stream, so one scope walks
// everything. IMAP (Yahoo) has NO global view — listMessages works on ONE folder — so
// we BACKFILL one scope per folder. New-mail polling stays INBOX-only: getNewer takes
// no folder at the freezr API layer, and new mail lands in the inbox anyway.
const ALL_SCOPE = '__all__'

function scopeFilterFromPrefs (prefs) {
  const raw = (prefs && prefs.folders) ? String(prefs.folders).trim() : ''
  if (!raw) return null
  const wanted = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  return wanted.length ? wanted : null
}

/** The list of backup scopes for an account. Gmail → one all-mail scope; IMAP → one per folder. */
async function resolveScopes (freezr, account, prefs) {
  if ((account.provider || '') !== 'imap') {
    return [{ key: ALL_SCOPE, labelIds: null, name: 'All Mail' }]
  }
  let folders = []
  try {
    const r = await freezr.connections.mail.listFolders({ connectionName: account.connectionName })
    folders = r.folders || []
  } catch (err) {
    if (isTokenExpired(err)) throw err
    return [{ key: 'INBOX', labelIds: ['INBOX'], name: 'INBOX' }] // degrade to inbox if listing fails
  }
  const filter = scopeFilterFromPrefs(prefs)
  const picked = !filter ? folders : folders.filter(f =>
    filter.includes(String(f.name || '').toLowerCase()) || filter.includes(String(f.id || '').toLowerCase()))
  const list = (picked.length ? picked : folders).map(f => ({ key: f.id, labelIds: [f.id], name: f.name || f.id }))
  return list.length ? list : [{ key: 'INBOX', labelIds: ['INBOX'], name: 'INBOX' }]
}

function readScopes (sync) {
  return (sync && sync.scopes && typeof sync.scopes === 'object') ? { ...sync.scopes } : {}
}

/** Per-scope backfill cursor, migrating a legacy single-cursor account into '__all__'. */
function scopeState (sync, key) {
  const scopes = readScopes(sync)
  if (scopes[key]) return { page_token: '', complete: false, ...scopes[key] }
  if (key === ALL_SCOPE && ((sync.page_token || '') !== '' || truthy(sync.complete))) {
    return { page_token: sync.page_token || '', complete: truthy(sync.complete) }
  }
  return { page_token: '', complete: false }
}

// ───────────────────────────── entry point ─────────────────────────────────────
export async function handler (freezr, params) {
  const now = Date.now()
  const prefs = await loadPrefs(freezr)

  // ── MASTER OFF SWITCH ─────────────────────────────────────────────────────────
  // The job does NOTHING unless background backup is explicitly enabled in prefs —
  // even if the cron fires or someone runs it on demand. This is the kill switch for
  // testing (and a safety net in production). `params.force` bypasses it so a "run
  // this once now" button can still work while automatic backup is paused.
  if (prefs.auto_backup_enabled !== true && prefs.auto_backup_enabled !== 'true' && !(params && params.force)) {
    return { ok: true, skipped: 'disabled', ranAt: now }
  }

  const batchSize = Number(prefs.batch_size) || 50
  const strip = prefs.strip_attachments !== false
  const deleteOnServerDelete = truthy(prefs.delete_on_server_delete)

  // Which accounts are selected for backup? The Status-page toggle writes `enabled`
  // onto each sync_status record; cross-reference with the live connection list so we
  // have the provider + a stable account object to archive.
  let accounts = []
  try {
    const res = await freezr.connections.mail.listAccounts()
    accounts = res.accounts || []
  } catch (err) {
    return { ok: false, error: 'listAccounts failed: ' + (err && err.message), ranAt: now }
  }

  const syncRecords = await listSyncStatus(freezr)
  const syncMap = {}
  syncRecords.forEach(s => { syncMap[s.account_id] = s })

  const enabled = accounts.filter(a => truthy((syncMap[a.connectionName] || {}).enabled))

  // Allow an explicit single-account run via params.connectionName (e.g. a "run now" button
  // that targets one account); otherwise process every enabled account.
  const targets = params && params.connectionName
    ? enabled.filter(a => a.connectionName === params.connectionName)
    : enabled

  // The one line per run: confirms the job fired and what it will process.
  LOG('run started', new Date(now).toISOString(),
    '| force:', !!(params && params.force),
    '| processing:', targets.map(a => a.connectionName))

  const report = []
  for (const account of targets) {
    const accId = account.connectionName
    const sync = (await getSyncStatus(freezr, accId)) || {}
    try {
      if (!truthy(sync.complete)) {
        // PHASE 1 — still walking history backwards: one batch + catch any brand-new mail.
        const back = await runBackfillBatch(freezr, account, { batchSize, strip, prefs })
        if (back.reauth) { report.push({ accId, reauth: true }); continue }
        const poll = await pollNewMail(freezr, account, { strip, deleteOnServerDelete })
        report.push({ accId, phase: 'backfill', ...back, newMail: poll.archived || 0, justCompleted: back.complete })
      } else {
        // PHASE 2 — archive complete: only poll for new mail, throttled to ~daily.
        const last = Number(sync.last_new_check_at) || 0
        if (now - last < NEW_CHECK_INTERVAL_MS) {
          report.push({ accId, phase: 'complete', skipped: 'throttled', nextCheckInMs: NEW_CHECK_INTERVAL_MS - (now - last) })
          continue
        }
        const poll = await pollNewMail(freezr, account, { strip, deleteOnServerDelete })
        if (poll.reauth) { report.push({ accId, reauth: true }); continue }
        await upsertSyncStatus(freezr, accId, { last_new_check_at: now })
        report.push({ accId, phase: 'complete', newMail: poll.archived || 0, attachments: poll.attCount || 0 })
      }
    } catch (err) {
      const msg = err && (err.message || String(err))
      await upsertSyncStatus(freezr, accId, { status: 'error', last_error: msg }).catch(() => {})
      report.push({ accId, error: msg })
    }
  }

  return { ok: true, ranAt: now, batchSize, strip, processed: report.length, accounts: report }
}

// ───────────────────────────── backfill (one page) ─────────────────────────────
/**
 * Retry queued failures, then page ONE batch of the first folder still backfilling
 * (newest→oldest), archive the new ones, and advance that folder's cursor. For Gmail
 * there is a single "all mail" scope; for IMAP one scope per folder. The account is
 * `complete` only once every scope is complete.
 */
async function runBackfillBatch (freezr, account, { batchSize, strip, prefs }) {
  const accId = account.connectionName
  const provider = account.provider || 'gmail'
  const sync = (await getSyncStatus(freezr, accId)) || {}

  await upsertSyncStatus(freezr, accId, { status: 'running', last_error: '' })

  // Seed the (INBOX) incremental cursor once, at the very start, so mail arriving DURING
  // the multi-run backfill is recoverable by the new-mail poll. getNewer() with no token
  // returns a baseline token only.
  if (!sync.sync_token) {
    try {
      const seed = await freezr.connections.mail.getNewer({ connectionName: accId })
      sync.sync_token = seed.nextToken || ''
      await upsertSyncStatus(freezr, accId, { sync_token: sync.sync_token })
    } catch (err) {
      if (isTokenExpired(err)) { await markReauth(freezr, accId); return { reauth: true } }
      // Non-fatal: continue; we just won't have a fresh new-mail cursor yet.
    }
  }

  let scopes
  try {
    scopes = await resolveScopes(freezr, account, prefs)
  } catch (err) {
    if (isTokenExpired(err)) { await markReauth(freezr, accId); return { reauth: true } }
    throw err
  }

  let archived = 0; let attCount = 0; let newestArchivedAt = 0
  let queue = Array.isArray(sync.failed) ? sync.failed : []

  // 1) Always retry the persistent failure queue first — recovers earlier transient gaps.
  const drained = await drainFailedQueue(freezr, accId, provider, strip, queue)
  archived += drained.archived; attCount += drained.attCount
  newestArchivedAt = Math.max(newestArchivedAt, drained.newestArchivedAt)
  queue = drained.queue

  // 2) Pick the first folder still needing backfill.
  let target = null
  for (const s of scopes) { if (!scopeState(sync, s.key).complete) { target = s; break } }
  const accountComplete = !target

  if (drained.reauth) {
    await commitBackfill(freezr, accId, sync, { scopes: readScopes(sync), archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: accountComplete, status: 'error' })
    await markReauth(freezr, accId)
    return { reauth: true, archived, attCount }
  }
  if (drained.aborted || accountComplete) {
    await commitBackfill(freezr, accId, sync, { scopes: readScopes(sync), archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: accountComplete, status: accountComplete ? 'idle' : 'paused', last_error: drained.aborted ? PAUSE_MSG : '' })
    return { archived, attCount, complete: accountComplete, batchSeen: 0, aborted: !!drained.aborted }
  }

  // 3) Page one batch of the target folder.
  const st = scopeState(sync, target.key)
  let listRes
  try {
    listRes = await freezr.connections.mail.listMessages({
      connectionName: accId,
      limit: batchSize,
      pageToken: st.page_token || undefined,
      labelIds: target.labelIds || undefined
    })
  } catch (err) {
    if (isTokenExpired(err)) {
      await commitBackfill(freezr, accId, sync, { scopes: readScopes(sync), archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: false, status: 'error' })
      await markReauth(freezr, accId); return { reauth: true, archived, attCount }
    }
    throw err
  }

  const messages = listRes.messages || []
  const nextPageToken = listRes.nextPageToken || null
  const existing = await findExistingMessageIds(freezr, messages.map(m => m.id))

  const proc = await archiveMetaList(freezr, accId, provider, messages, strip, existing)
  archived += proc.archived; attCount += proc.attCount
  newestArchivedAt = Math.max(newestArchivedAt, proc.newestArchivedAt)

  const newScopes = readScopes(sync)

  if (proc.reauth) {
    // Page unfinished — DON'T advance the scope cursor; re-list next run (dedup skips done).
    newScopes[target.key] = { page_token: st.page_token || '', complete: st.complete }
    await commitBackfill(freezr, accId, sync, { scopes: newScopes, archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: false, status: 'error' })
    await markReauth(freezr, accId)
    return { reauth: true, archived, attCount }
  }

  if (proc.aborted) {
    // Connectivity mid-page — keep the cursor put; the re-list retries the unfinished page,
    // so we DON'T queue this page's failures (they'd be re-listed and double-counted).
    newScopes[target.key] = { page_token: st.page_token || '', complete: st.complete }
    await commitBackfill(freezr, accId, sync, { scopes: newScopes, archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: false, status: 'paused', last_error: PAUSE_MSG })
    return { archived, attCount, complete: false, batchSeen: messages.length, aborted: true }
  }

  // Clean page: advance the scope cursor, queue its (rare) survivors, roll up oldest-seen.
  queue = addFailures(queue, proc.newFailures)
  const scopeComplete = !nextPageToken
  newScopes[target.key] = { page_token: nextPageToken || '', complete: scopeComplete }
  let bo = Infinity
  for (const m of messages) { const t = Number(m.receivedAt || 0); if (t > 0 && t < bo) bo = t }
  const batchOldest = bo < Infinity ? bo : null

  const allComplete = scopes.every(s => (newScopes[s.key] || scopeState(sync, s.key)).complete)

  await commitBackfill(freezr, accId, sync, {
    scopes: newScopes, archived, attCount, newestArchivedAt, queue, batchOldest,
    complete: allComplete, status: allComplete ? 'idle' : 'paused', last_error: ''
  })

  return { archived, attCount, complete: allComplete, batchSeen: messages.length, scope: target.name }
}

/**
 * Persist a backfill result. Counts are ADDED to the running totals; scopes/cursors are
 * written as given; oldest/newest only move in the safe direction. Pass last_error only
 * when you want to set it (reauth paths omit it so markReauth's message survives).
 */
async function commitBackfill (freezr, accId, sync, f) {
  const prevOldest = Number(sync.oldest_archived_at) || Infinity
  const newOldest = (f.batchOldest != null && f.batchOldest < prevOldest) ? f.batchOldest : (Number(sync.oldest_archived_at) || 0)
  const fields = {
    scopes: f.scopes,
    complete: f.complete,
    status: f.status,
    messages_archived: (Number(sync.messages_archived) || 0) + (f.archived || 0),
    attachments_archived: (Number(sync.attachments_archived) || 0) + (f.attCount || 0),
    last_synced_at: Date.now(),
    newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, f.newestArchivedAt || 0),
    oldest_archived_at: newOldest < Infinity ? newOldest : (sync.oldest_archived_at || 0),
    failed: f.queue || []
  }
  if (f.last_error !== undefined) fields.last_error = f.last_error
  await upsertSyncStatus(freezr, accId, fields)
}

// ───────────────────────────── new-mail poll ───────────────────────────────────
/**
 * Archive only NEW messages via getNewer(). NEVER touches `complete` / `page_token` /
 * `status` — safe to call both during backfill (catch fresh arrivals) and in the
 * steady state.
 *
 *  - DRAIN: getNewer() returns at most a page of changes per call; we loop on its
 *    nextToken until a call comes back empty, so a large backlog is caught up in one run.
 *  - EXPIRED → CATCH-UP: when the delta window has elapsed we do NOT re-seed from "now"
 *    (which silently drops everything that arrived during the gap). For a COMPLETE
 *    account we page listMessages newest-first and archive whatever is missing, then
 *    re-seed. For an account still backfilling, the backward walk will reach that mail
 *    anyway, so re-seeding from now is safe.
 */
async function pollNewMail (freezr, account, { strip, deleteOnServerDelete }) {
  const accId = account.connectionName
  const provider = account.provider || 'gmail'
  const sync = (await getSyncStatus(freezr, accId)) || {}

  try {
    if (!sync.sync_token) {
      const seed = await freezr.connections.mail.getNewer({ connectionName: accId })
      await upsertSyncStatus(freezr, accId, { sync_token: seed.nextToken || '' })
      return { archived: 0, attCount: 0, seeded: true }
    }

    let archived = 0; let attCount = 0; let newestArchivedAt = 0; let seen = 0; let expired = false
    let token = sync.sync_token
    let queue = Array.isArray(sync.failed) ? sync.failed : []

    // Retry queued failures first (recovers gaps left by earlier transient errors).
    const drained = await drainFailedQueue(freezr, accId, provider, strip, queue)
    archived += drained.archived; attCount += drained.attCount
    newestArchivedAt = Math.max(newestArchivedAt, drained.newestArchivedAt)
    queue = drained.queue
    if (drained.reauth) {
      await commitPoll(freezr, accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'error' })
      await markReauth(freezr, accId); return { reauth: true, archived, attCount }
    }

    const MAX_DRAIN_PAGES = 50  // safety backstop
    for (let page = 0; page < MAX_DRAIN_PAGES; page++) {
      const res = await freezr.connections.mail.getNewer({ connectionName: accId, lastToken: token })
      if (res.expired) { expired = true; break }

      const added = (res.changes || [])
        .filter(c => c.type === 'messageAdded' && c.message)
        .map(c => c.message)
      seen += added.length

      // getNewer returns additions oldest→newest, so on a clean run the newest is archived
      // last and newest_archived_at lands correct; on abort the cursor stays put and replays.
      const existing = await findExistingMessageIds(freezr, added.map(m => m.id))
      const proc = await archiveMetaList(freezr, accId, provider, added, strip, existing)
      archived += proc.archived; attCount += proc.attCount
      newestArchivedAt = Math.max(newestArchivedAt, proc.newestArchivedAt)
      if (proc.reauth) {
        await commitPoll(freezr, accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'error' })
        await markReauth(freezr, accId); return { reauth: true, archived, attCount }
      }

      // Reflect moves + deletes for already-archived messages in the same page of changes.
      await applyMetadataChanges(freezr, accId, res.changes || [], { deleteOnServerDelete })

      if (proc.aborted) {
        // Connectivity — stop WITHOUT advancing the cursor; getNewer replays this page next run.
        await commitPoll(freezr, accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'paused', last_error: PAUSE_MSG })
        return { archived, attCount, batchSeen: seen, aborted: true }
      }

      queue = addFailures(queue, proc.newFailures) // cursor advancing → survivors must be queued
      token = res.nextToken || token
      if (!res.changes || res.changes.length === 0) break
    }

    if (expired) {
      // Only a COMPLETE account can trust "first fully-archived page = caught up".
      // While still backfilling, the backward walk recovers the gap, so just re-seed.
      if (truthy(sync.complete)) {
        const caught = await catchUpNewMail(freezr, accId, provider, strip, queue)
        archived += caught.archived
        attCount += caught.attCount
        if (caught.newestArchivedAt > newestArchivedAt) newestArchivedAt = caught.newestArchivedAt
        queue = caught.queue
        if (caught.reauth) {
          await commitPoll(freezr, accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'error' })
          await markReauth(freezr, accId); return { reauth: true, archived, attCount }
        }
      }
      const seed = await freezr.connections.mail.getNewer({ connectionName: accId })
      token = seed.nextToken || ''
    }

    await commitPoll(freezr, accId, sync, { token, archived, attCount, newestArchivedAt, queue, last_error: '' })
    return { archived, attCount, batchSeen: seen, expired }
  } catch (err) {
    if (isTokenExpired(err)) { await markReauth(freezr, accId); return { reauth: true } }
    throw err
  }
}

/** Persist a poll result. Never touches `complete`/scope cursors; status set only when given. */
async function commitPoll (freezr, accId, sync, f) {
  const fields = {
    sync_token: f.token || sync.sync_token || '',
    messages_archived: (Number(sync.messages_archived) || 0) + (f.archived || 0),
    attachments_archived: (Number(sync.attachments_archived) || 0) + (f.attCount || 0),
    last_synced_at: Date.now(),
    newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, f.newestArchivedAt || 0),
    failed: f.queue || []
  }
  if (f.status !== undefined) fields.status = f.status
  if (f.last_error !== undefined) fields.last_error = f.last_error
  await upsertSyncStatus(freezr, accId, fields)
}

/**
 * Gap-recovery scan (headless) for a COMPLETE account whose incremental cursor expired.
 * Pages listMessages newest-first, archives anything missing, and stops at the first
 * fully-archived page. Mirrors catchUpNewMail in sync.js.
 * @returns {object} { archived, attCount, newestArchivedAt } or { reauth:true }
 */
async function catchUpNewMail (freezr, accId, provider, strip, queue) {
  const MAX_PAGES = 20
  const PAGE = 50
  let pageToken
  let archived = 0
  let attCount = 0
  let newestArchivedAt = 0

  for (let page = 0; page < MAX_PAGES; page++) {
    let listRes
    try {
      listRes = await freezr.connections.mail.listMessages({ connectionName: accId, limit: PAGE, pageToken })
    } catch (err) {
      if (isTokenExpired(err)) return { reauth: true, archived, attCount, newestArchivedAt, queue }
      throw err
    }
    const messages = listRes.messages || []
    if (!messages.length) break

    const existing = await findExistingMessageIds(freezr, messages.map(m => m.id))
    const proc = await archiveMetaList(freezr, accId, provider, messages, strip, existing)
    archived += proc.archived
    attCount += proc.attCount
    newestArchivedAt = Math.max(newestArchivedAt, proc.newestArchivedAt)
    if (proc.reauth) return { reauth: true, archived, attCount, newestArchivedAt, queue }
    if (!proc.aborted) queue = addFailures(queue, proc.newFailures)

    // A page that surfaced nothing new (archived none, failed none) = we've reached
    // already-known mail; everything beyond is older and already archived.
    const newThisPage = proc.archived + proc.newFailures.length
    if (proc.aborted) break
    if (newThisPage === 0) break
    pageToken = listRes.nextPageToken
    if (!pageToken) break
  }

  return { archived, attCount, newestArchivedAt, queue }
}

// ───────────────────────────── archive one message ─────────────────────────────
/** Fetch, store (EML + stripped attachments as Blobs), and index a single message. */
async function archiveOne (freezr, accId, provider, meta, strip) {
  const res = await freezr.connections.mail.getMessage({ connectionName: accId, messageId: meta.id })
  const full = res.message || {}
  const attManifest = full.attachments || []

  const receivedAt = Number(meta.receivedAt || full.receivedAt || 0)
  const baseFolder = safeName(accId) + '/' + monthFolder(receivedAt) // e.g. gmailWork/2026-03
  const attFolder = baseFolder + '/' + safeName(meta.id)

  const strippedRefs = []
  const inlineAttachments = []
  let attBytes = 0

  for (const att of attManifest) {
    // Headless: getAttachment returns a Blob (no browser needed).
    const blob = await freezr.connections.mail.getAttachment({
      connectionName: accId,
      messageId: meta.id,
      attachmentId: att.id,
      filename: att.filename,
      mimeType: att.mimeType
    })
    attBytes += (blob && blob.size) || 0

    if (strip) {
      const fileName = safeName(att.id) + '__' + safeFileName(att.filename || 'attachment')
      // Headless upload accepts a Blob directly (no `File`).
      const up = await freezr.upload(blob, {
        targetFolder: attFolder,
        fileName,
        data: {
          kind: 'attachment',
          message_id: meta.id,
          account_id: accId,
          filename: att.filename || '',
          content_id: att.contentId || '',
          title: '',
          description: ''
        }
      })
      const filePath = up._id || up.fileId || up.path
      strippedRefs.push({ file_ref: filePath, filename: att.filename, mime_type: att.mimeType, size: att.sizeBytes || (blob && blob.size) || 0, cid: att.contentId || '' })
    } else {
      const b64 = Buffer.from(await blob.arrayBuffer()).toString('base64')
      inlineAttachments.push({ filename: att.filename, mimeType: att.mimeType, base64: b64, cid: att.contentId || '' })
    }
  }

  const emlText = buildEml(full, meta, { strippedRefs, inlineAttachments })
  const emlName = safeName(meta.id) + '.eml'
  const emlBlob = new Blob([emlText], { type: 'message/rfc822' })
  const emlUp = await freezr.upload(emlBlob, {
    targetFolder: baseFolder,
    fileName: emlName,
    data: { kind: 'eml', message_id: meta.id, account_id: accId }
  })
  const emlPath = emlUp._id || emlUp.fileId || emlUp.path

  const bodyText = full.bodyText || ''
  const bodyHtml = full.bodyHtml || ''
  const totalSize = byteLength(bodyText) + byteLength(bodyHtml) + attBytes

  const from = full.from || meta.from || {}
  const to = full.to || meta.to || []
  const cc = full.cc || meta.cc || []
  const bcc = full.bcc || meta.bcc || []
  const all = collectAddresses(from, to, cc, bcc)

  const subject = full.subject || meta.subject || ''
  const bodyForWords = bodyText || htmlToText(bodyHtml)
  const names = [from, ...to, ...cc, ...bcc].map(a => (a && a.name) || '').join(' ')
  const searchWords = [...new Set([
    ...extractSearchWords([subject, bodyForWords, names], { minLen: 5, cap: 1000 }),
    ...all
  ])]

  // "Has attachments" means REAL attachments only. We discount just the small inline
  // signature images (cid-referenced in the body, image/*, < INLINE_IMAGE_MAX_BYTES). A large inline photo,
  // a non-image, or anything not cid-referenced still counts — so genuine attachments
  // (including Apple Mail / Outlook inline-disposition PDFs and photos) aren't dropped.
  const referenced = referencedCids(full.bodyHtml)
  const hasRealAttachments = attManifest.some(a =>
    !isDecorativeInlineImage(a.contentId, a.mimeType, a.sizeBytes, referenced))

  await writeMessageRecord(freezr, toMessageRecord(accId, provider, meta, full, emlPath, hasRealAttachments, {
    totalSize, searchWords, from, to, cc, bcc, all
  }))

  return { attachmentCount: strip ? strippedRefs.length : 0, receivedAt }
}

function collectAddresses (from, to, cc, bcc) {
  const seen = new Set()
  const all = []
  const push = (a) => {
    if (!a || !a.address) return
    const addr = String(a.address).toLowerCase()
    if (seen.has(addr)) return
    seen.add(addr)
    all.push(addr)
  }
  push(from)
  ;(to || []).forEach(push)
  ;(cc || []).forEach(push)
  ;(bcc || []).forEach(push)
  return all
}

function toMessageRecord (accId, provider, meta, full, emlPath, hasAtt, extras = {}) {
  const from = extras.from || full.from || meta.from || {}
  const to = extras.to || full.to || meta.to || []
  const cc = extras.cc || full.cc || meta.cc || []
  const bcc = extras.bcc || full.bcc || meta.bcc || []
  const all = extras.all || collectAddresses(from, to, cc, bcc)

  return {
    message_id: meta.id,
    account_id: accId,
    thread_id: meta.threadId || full.threadId || '',
    provider,
    from_address: from.address || '',
    from_name: from.name || '',
    to_addresses: to,
    cc_addresses: cc,
    bcc_addresses: bcc,
    all_addresses: all,
    subject: full.subject || meta.subject || '',
    received_at: Number(meta.receivedAt || full.receivedAt || 0),
    folders: full.labels || meta.labels || [],
    is_read: !!(meta.isRead != null ? meta.isRead : full.isRead),
    is_starred: false,
    has_attachments: !!hasAtt,
    provider_deleted: false,
    total_size: extras.totalSize || 0,
    search_words: extras.searchWords || [],
    history_id: '',
    synced_at: Date.now(),
    eml_path: emlPath
  }
}

// ───────────────────────────── data access ─────────────────────────────────────
function syncId (accountId) {
  return 'sync_' + String(accountId).replace(/[^a-zA-Z0-9_-]/g, '_')
}

async function loadPrefs (freezr) {
  try { return (await freezr.read('prefs', PREFS_ID)) || {} } catch (err) { return {} }
}

async function listSyncStatus (freezr) {
  try { return (await freezr.query('sync_status', {})) || [] } catch (err) { return [] }
}

async function getSyncStatus (freezr, accountId) {
  try { return await freezr.read('sync_status', syncId(accountId)) } catch (err) { return null }
}

async function upsertSyncStatus (freezr, accountId, fields) {
  const existing = (await getSyncStatus(freezr, accountId)) || {}
  const merged = { ...existing, ...fields, account_id: accountId }
  delete merged._id
  delete merged._date_modified
  return await freezr.create('sync_status', merged, { data_object_id: syncId(accountId), upsert: true })
}

async function findExistingMessageIds (freezr, ids) {
  if (!ids || !ids.length) return new Set()
  const rows = await freezr.query('messages', { message_id: { $in: ids } }, { count: ids.length })
  return new Set((rows || []).map(r => r.message_id))
}

async function writeMessageRecord (freezr, rec) {
  return await freezr.create('messages', rec)
}

// ── Reflecting provider-side changes (moves / deletes) — mirrors syncData.js ─────
async function findMessageRecord (freezr, accountId, messageId) {
  const rows = await freezr.query('messages',
    { account_id: accountId, message_id: messageId }, { count: 1 })
  return (rows && rows[0]) || null
}

/** Apply a folder/label delta to an archived record. Returns true if folders changed. */
async function applyFolderChange (freezr, accountId, messageId, labels, added) {
  const rec = await findMessageRecord(freezr, accountId, messageId)
  if (!rec) return false
  const current = Array.isArray(rec.folders) ? rec.folders : []
  const set = new Set(current)
  ;(Array.isArray(labels) ? labels : [labels]).filter(Boolean)
    .forEach(l => { if (added) set.add(l); else set.delete(l) })
  const next = [...set]
  if (next.slice().sort().join(' ') === current.slice().sort().join(' ')) return false
  await freezr.updateFields('messages', rec._id, { folders: next })
  return true
}

/** Flag an archived record as deleted-on-server, KEEPING the local copy. */
async function flagProviderDeleted (freezr, accountId, messageId) {
  const rec = await findMessageRecord(freezr, accountId, messageId)
  if (!rec || rec.provider_deleted === true) return false
  await freezr.updateFields('messages', rec._id, { provider_deleted: true })
  return true
}

/** Permanently remove an archived message locally: EML file + attachment files + record. */
async function deleteLocalCompletely (freezr, accountId, messageId) {
  const rec = await findMessageRecord(freezr, accountId, messageId)
  if (!rec) return false
  if (rec.eml_path) {
    try { await freezr.deleteFile(rec.eml_path) } catch (e) { console.warn('Could not delete EML', rec.eml_path, e && e.message) }
  }
  try {
    const atts = await freezr.query('files',
      { kind: 'attachment', message_id: messageId, account_id: accountId })
    for (const a of (atts || [])) {
      try { await freezr.deleteFile(a._id) } catch (e) { console.warn('Could not delete attachment', a._id, e && e.message) }
    }
  } catch (e) { console.warn('Could not list attachments for delete', e && e.message) }
  await freezr.delete('messages', rec._id)
  return true
}

/**
 * Reflect non-add provider changes onto already-archived records (moves + deletes).
 * Pure DB writes — log and continue on failure. The counter isn't adjusted here; the
 * Status page reconciles messages_archived from the collection on next view.
 */
async function applyMetadataChanges (freezr, accId, changes, { deleteOnServerDelete }) {
  for (const c of changes) {
    if (!c || !c.messageId) continue // messageAdded carries `message`, not `messageId`
    try {
      if (c.type === 'labelAdded') await applyFolderChange(freezr, accId, c.messageId, c.labels, true)
      else if (c.type === 'labelRemoved') await applyFolderChange(freezr, accId, c.messageId, c.labels, false)
      else if (c.type === 'messageDeleted') {
        if (deleteOnServerDelete) await deleteLocalCompletely(freezr, accId, c.messageId)
        else await flagProviderDeleted(freezr, accId, c.messageId)
      }
    } catch (err) {
      console.warn('📥[backup] could not apply provider change', c.type, c.messageId, err && err.message)
    }
  }
}

async function markReauth (freezr, accId) {
  await upsertSyncStatus(freezr, accId, {
    status: 'error',
    last_error: 'Mail connection needs re-authorisation. Reconnect it at /account/resources, then this job will resume.'
  }).catch(() => {})
}

// ───────────────────────────── helpers ─────────────────────────────────────────
function truthy (v) { return v === true || v === 'true' }

/** Detect a token-expiry signal without a browser to redirect. */
function isTokenExpired (err) {
  if (!err) return false
  const body = err.body || {}
  const code = err.code || body.error || ''
  const msg = String(err.message || '')
  return code === 'token_expired' || /token[_\s-]?expired/i.test(msg) || /token[_\s-]?expired/i.test(JSON.stringify(body))
}

// ───────────────────────── EML builders (pure; mirror eml.js) ───────────────────
const CRLF = '\r\n'

function safeName (s) { return String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'item' }
function safeFileName (s) { return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'file' }

function monthFolder (receivedAt) {
  const t = Number(receivedAt)
  if (!t) return 'no-date'
  const d = new Date(t)
  if (isNaN(d.getTime())) return 'no-date'
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0')
}

function byteLength (str) {
  if (!str) return 0
  return new TextEncoder().encode(String(str)).length
}

// Content-IDs referenced from body HTML via a cid: link — the inline images that render
// inside the message (mirror of eml.js referencedCids).
function referencedCids (bodyHtml) {
  const set = new Set()
  if (!bodyHtml) return set
  const re = /["'(]\s*cid:([^"')\s>]+)/gi
  let m
  while ((m = re.exec(bodyHtml))) {
    let id = m[1]
    try { id = decodeURIComponent(id) } catch (e) { /* keep raw */ }
    id = id.replace(/^</, '').replace(/>$/, '').trim()
    if (id) set.add(id)
  }
  return set
}

// A decorative inline signature image: cid-referenced in the body, image/*, and < INLINE_IMAGE_MAX_BYTES
// (mirror of eml.js isDecorativeInlineImage). Larger / non-image / unreferenced = real.
const INLINE_IMAGE_MAX_BYTES = 20 * 1024
function isDecorativeInlineImage (cid, mimeType, sizeBytes, referencedCidSet) {
  if (!cid || !referencedCidSet || !referencedCidSet.has(cid)) return false
  if (!/^image\//i.test(String(mimeType || ''))) return false
  const size = Number(sizeBytes) || 0
  return size > 0 && size < INLINE_IMAGE_MAX_BYTES
}

function htmlToText (html) {
  if (!html) return ''
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractSearchWords (parts = [], opts = {}) {
  const minLen = opts.minLen != null ? opts.minLen : 5
  const cap = opts.cap != null ? opts.cap : 1000
  const text = parts.filter(Boolean).join(' ').toLowerCase()
  const words = text.match(/[a-z0-9]+/g) || []
  const set = new Set()
  for (const w of words) {
    if (w.length > minLen) {
      set.add(w)
      if (set.size >= cap) break
    }
  }
  return [...set]
}

function formatAddr (a) {
  if (!a) return ''
  if (typeof a === 'string') return a
  return a.name ? '"' + a.name + '" <' + (a.address || '') + '>' : (a.address || '')
}

function formatAddrList (list) {
  if (!list) return ''
  if (!Array.isArray(list)) list = [list]
  return list.map(formatAddr).filter(Boolean).join(', ')
}

function chunk76 (b64) { return b64.replace(/.{76}/g, '$&' + CRLF) }

function buildEml (full, meta, opts = {}) {
  const { strippedRefs = [], inlineAttachments = [] } = opts
  const from = full.from || meta.from || {}
  const to = full.to || meta.to || []
  const cc = full.cc || meta.cc || []
  const subject = full.subject || meta.subject || ''
  const date = new Date(Number(meta.receivedAt || full.receivedAt || Date.now())).toUTCString()
  const bodyText = full.bodyText || ''
  const bodyHtml = full.bodyHtml || ''

  const headers = []
  headers.push('From: ' + formatAddr(from))
  if (to.length) headers.push('To: ' + formatAddrList(to))
  if (cc.length) headers.push('Cc: ' + formatAddrList(cc))
  headers.push('Subject: ' + subject)
  headers.push('Date: ' + date)
  headers.push('Message-ID: <' + (meta.id || '') + '>')
  headers.push('MIME-Version: 1.0')
  strippedRefs.forEach(a => {
    headers.push('X-Freezr-Attachment: id="' + (a.file_ref || '') + '"; filename="' + (a.filename || '') + '"; mime="' + (a.mime_type || '') + '"' + (a.cid ? '; cid="' + a.cid + '"' : ''))
  })

  const part = bodyPart(bodyText, bodyHtml)

  if (inlineAttachments.length) {
    const mixed = 'mix_' + Math.random().toString(36).slice(2)
    const out = []
    out.push(headers.join(CRLF))
    out.push('Content-Type: multipart/mixed; boundary="' + mixed + '"')
    out.push('')
    out.push('--' + mixed)
    out.push('Content-Type: ' + part.contentType)
    out.push('')
    out.push(part.content)
    inlineAttachments.forEach(a => {
      out.push('--' + mixed)
      out.push('Content-Type: ' + (a.mimeType || 'application/octet-stream') + '; name="' + (a.filename || '') + '"')
      out.push('Content-Transfer-Encoding: base64')
      if (a.cid) out.push('Content-ID: <' + a.cid + '>')
      out.push('Content-Disposition: ' + (a.cid ? 'inline' : 'attachment') + '; filename="' + (a.filename || '') + '"')
      out.push('')
      out.push(chunk76(a.base64 || ''))
    })
    out.push('--' + mixed + '--')
    return out.join(CRLF)
  }

  return [headers.join(CRLF), 'Content-Type: ' + part.contentType, '', part.content].join(CRLF)
}

function bodyPart (bodyText, bodyHtml) {
  if (bodyText && bodyHtml) {
    const b = 'alt_' + Math.random().toString(36).slice(2)
    return {
      contentType: 'multipart/alternative; boundary="' + b + '"',
      content: [
        '--' + b, 'Content-Type: text/plain; charset="utf-8"', 'Content-Transfer-Encoding: 8bit', '', bodyText,
        '--' + b, 'Content-Type: text/html; charset="utf-8"', 'Content-Transfer-Encoding: 8bit', '', bodyHtml,
        '--' + b + '--'
      ].join(CRLF)
    }
  }
  if (bodyHtml) return { contentType: 'text/html; charset="utf-8"', content: bodyHtml }
  return { contentType: 'text/plain; charset="utf-8"', content: bodyText }
}
