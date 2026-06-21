/**
 * jobs/backup/index.mjs — Background backup job for Email Cabinet.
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
        const back = await runBackfillBatch(freezr, account, { batchSize, strip })
        if (back.reauth) { report.push({ accId, reauth: true }); continue }
        const poll = await pollNewMail(freezr, account, { strip })
        report.push({ accId, phase: 'backfill', ...back, newMail: poll.archived || 0, justCompleted: back.complete })
      } else {
        // PHASE 2 — archive complete: only poll for new mail, throttled to ~daily.
        const last = Number(sync.last_new_check_at) || 0
        if (now - last < NEW_CHECK_INTERVAL_MS) {
          report.push({ accId, phase: 'complete', skipped: 'throttled', nextCheckInMs: NEW_CHECK_INTERVAL_MS - (now - last) })
          continue
        }
        const poll = await pollNewMail(freezr, account, { strip })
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
/** Page one batch of (oldest-unseen) history, archive new ones, advance the cursor. */
async function runBackfillBatch (freezr, account, { batchSize, strip }) {
  const accId = account.connectionName
  const provider = account.provider || 'gmail'
  const sync = (await getSyncStatus(freezr, accId)) || {}

  await upsertSyncStatus(freezr, accId, { status: 'running', last_error: '' })

  // Seed the incremental cursor at the START of the first run so mail arriving DURING the
  // (multi-run) backfill is recoverable by the new-mail poll. getNewer() with no token
  // returns a baseline token only.
  if (!sync.sync_token) {
    try {
      const seed = await freezr.connections.mail.getNewer({ connectionName: accId })
      sync.sync_token = seed.nextToken || ''
      await upsertSyncStatus(freezr, accId, { sync_token: sync.sync_token })
    } catch (err) {
      if (isTokenExpired(err)) { await markReauth(freezr, accId); return { reauth: true } }
      // Non-fatal: continue the backfill; we just won't have a fresh new-mail cursor yet.
    }
  }

  let listRes
  try {
    listRes = await freezr.connections.mail.listMessages({
      connectionName: accId,
      limit: batchSize,
      pageToken: sync.page_token || undefined
    })
  } catch (err) {
    if (isTokenExpired(err)) { await markReauth(freezr, accId); return { reauth: true } }
    throw err
  }

  const messages = listRes.messages || []
  const nextPageToken = listRes.nextPageToken || null
  const existing = await findExistingMessageIds(freezr, messages.map(m => m.id))

  let archived = 0
  let attCount = 0
  for (const meta of messages) {
    if (existing.has(meta.id)) continue
    try {
      const r = await archiveOne(freezr, accId, provider, meta, strip)
      archived++
      attCount += r.attachmentCount
    } catch (err) {
      if (isTokenExpired(err)) { await markReauth(freezr, accId); return { reauth: true, archived, attCount } }
      // Skip a single bad message rather than failing the whole batch. Genuine failures
      // are kept visible (not routine noise) — remove this warn too if you want silence.
      console.warn('📥[backup] archive failed for', meta.id, '|', err && err.message)
    }
  }

  const complete = !nextPageToken

  // Track the oldest receivedAt seen so the UI can show how far back the archive reaches.
  let batchOldest = Infinity
  for (const m of messages) {
    const t = Number(m.receivedAt || 0)
    if (t > 0 && t < batchOldest) batchOldest = t
  }
  const prevOldest = Number(sync.oldest_archived_at) || Infinity
  const newOldest = batchOldest < prevOldest ? batchOldest : prevOldest

  await upsertSyncStatus(freezr, accId, {
    page_token: nextPageToken || '',
    complete,
    status: complete ? 'idle' : 'paused',
    messages_archived: (Number(sync.messages_archived) || 0) + archived,
    attachments_archived: (Number(sync.attachments_archived) || 0) + attCount,
    last_synced_at: Date.now(),
    last_error: '',
    oldest_archived_at: newOldest < Infinity ? newOldest : (sync.oldest_archived_at || 0)
  })

  return { archived, attCount, complete, batchSeen: messages.length }
}

// ───────────────────────────── new-mail poll ───────────────────────────────────
/**
 * Archive only NEW messages via getNewer(). NEVER touches `complete` / `page_token` /
 * `status` — safe to call both during backfill (catch fresh arrivals) and in the
 * steady state. Re-seeds the cursor if the provider's delta window has elapsed.
 */
async function pollNewMail (freezr, account, { strip }) {
  const accId = account.connectionName
  const provider = account.provider || 'gmail'
  const sync = (await getSyncStatus(freezr, accId)) || {}

  try {
    if (!sync.sync_token) {
      const seed = await freezr.connections.mail.getNewer({ connectionName: accId })
      await upsertSyncStatus(freezr, accId, { sync_token: seed.nextToken || '' })
      return { archived: 0, attCount: 0, seeded: true }
    }

    const res = await freezr.connections.mail.getNewer({ connectionName: accId, lastToken: sync.sync_token })

    if (res.expired) {
      // Window elapsed — re-seed from "now". No OLDER mail is lost (backfill covers it);
      // newer mail flows in on subsequent runs.
      const seed = await freezr.connections.mail.getNewer({ connectionName: accId })
      await upsertSyncStatus(freezr, accId, { sync_token: seed.nextToken || '' })
      return { archived: 0, attCount: 0, expired: true }
    }

    const added = (res.changes || [])
      .filter(c => c.type === 'messageAdded' && c.message)
      .map(c => c.message)

    const existing = await findExistingMessageIds(freezr, added.map(m => m.id))

    let archived = 0
    let attCount = 0
    for (const meta of added) {
      if (existing.has(meta.id)) continue
      try {
        const r = await archiveOne(freezr, accId, provider, meta, strip)
        archived++
        attCount += r.attachmentCount
      } catch (err) {
        if (isTokenExpired(err)) { await markReauth(freezr, accId); return { reauth: true, archived, attCount } }
        console.warn('archive (new) failed for', meta.id, err && err.message)
      }
    }

    await upsertSyncStatus(freezr, accId, {
      sync_token: res.nextToken || sync.sync_token || '',
      messages_archived: (Number(sync.messages_archived) || 0) + archived,
      attachments_archived: (Number(sync.attachments_archived) || 0) + attCount,
      last_synced_at: Date.now(),
      last_error: ''
    })
    return { archived, attCount, batchSeen: added.length }
  } catch (err) {
    if (isTokenExpired(err)) { await markReauth(freezr, accId); return { reauth: true } }
    throw err
  }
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
          title: '',
          description: ''
        }
      })
      const filePath = up._id || up.fileId || up.path
      strippedRefs.push({ file_ref: filePath, filename: att.filename, mime_type: att.mimeType })
    } else {
      const b64 = Buffer.from(await blob.arrayBuffer()).toString('base64')
      inlineAttachments.push({ filename: att.filename, mimeType: att.mimeType, base64: b64 })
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

  await writeMessageRecord(freezr, toMessageRecord(accId, provider, meta, full, emlPath, attManifest.length > 0, {
    totalSize, searchWords, from, to, cc, bcc, all
  }))

  return { attachmentCount: strip ? strippedRefs.length : 0 }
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
    headers.push('X-Freezr-Attachment: id="' + (a.file_ref || '') + '"; filename="' + (a.filename || '') + '"; mime="' + (a.mime_type || '') + '"')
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
      out.push('Content-Disposition: attachment; filename="' + (a.filename || '') + '"')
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
