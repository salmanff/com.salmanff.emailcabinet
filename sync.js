/**
 * sync.js — Backup orchestration. Pages one batch from a mail connection,
 * archives each message (EML + stripped attachments), and advances the cursor.
 * Shared by the Status page button and (later) the background job.
 */

import {
  getSyncStatus, upsertSyncStatus, findExistingMessageIds,
  writeMessageRecord, applyFolderChange, flagProviderDeleted, deleteLocalCompletely
} from './syncData.js'
import {
  buildEml, safeName, safeFileName, monthFolder,
  arrayBufferToBase64, byteLength, htmlToText, extractSearchWords,
  referencedCids, isDecorativeInlineImage
} from './eml.js'

const mail = () => freezr.connections.mail

/** Booleans are persisted as strings in sync_status — read them tolerantly. */
function truthy (v) { return v === true || v === 'true' }

// ───────────────────────── resilient archiving (Part A) ─────────────────────────
// Never let a single message failure silently advance the cursor past unarchived mail.
//   • INLINE_RETRIES    immediate retries absorb transient blips.
//   • a persistent failure QUEUE (sync_status.failed) re-tries survivors on later runs
//     up to MAX_ARCHIVE_RETRIES, so a skipped message is never lost to a gap.
//   • CONSECUTIVE_ABORT back-to-back failures ⇒ connectivity: stop without advancing.
const INLINE_RETRIES = 2
const MAX_ARCHIVE_RETRIES = 4
const CONSECUTIVE_ABORT = 3
const PAUSE_MSG = 'Backup paused after repeated fetch failures — will retry next run.'
const ALL_SCOPE = '__all__'

function errMsg (e) { return String((e && e.message) || e || 'unknown error').slice(0, 300) }

/** Archive one message, retrying transient errors inline. → {ok,result} | {reauth} | {failed,error} */
async function archiveWithRetry (accId, provider, meta, strip) {
  let lastErr
  for (let attempt = 0; attempt <= INLINE_RETRIES; attempt++) {
    try { return { ok: true, result: await archiveOne(accId, provider, meta, strip) } } catch (err) {
      if (mail().handleTokenExpired(err)) return { reauth: true }
      lastErr = err
    }
  }
  return { failed: true, error: errMsg(lastErr) }
}

/** Archive a list of metas; remember failures for retry; bail on reauth/connectivity. */
async function archiveMetaList (accId, provider, metas, strip, existing, onProgress) {
  let archived = 0; let attCount = 0; let newestArchivedAt = 0; let consecutive = 0; let done = 0
  const total = metas.length
  const newFailures = []
  for (const meta of metas) {
    done++
    if (!existing || !existing.has(meta.id)) {
      const res = await archiveWithRetry(accId, provider, meta, strip)
      if (res.reauth) return { archived, attCount, newestArchivedAt, newFailures, reauth: true }
      if (res.ok) {
        archived++
        attCount += res.result.attachmentCount
        if (res.result.receivedAt > newestArchivedAt) newestArchivedAt = res.result.receivedAt
        consecutive = 0
      } else {
        newFailures.push(meta.id)
        if (++consecutive >= CONSECUTIVE_ABORT) {
          if (onProgress) onProgress({ phase: 'archiving', total, done })
          return { archived, attCount, newestArchivedAt, newFailures, aborted: true }
        }
      }
    }
    if (onProgress) onProgress({ phase: 'archiving', total, done })
  }
  return { archived, attCount, newestArchivedAt, newFailures }
}

/** Retry the persistent failure queue; return archived counts + the queue to persist. */
async function drainFailedQueue (accId, provider, strip, queue) {
  if (!Array.isArray(queue) || queue.length === 0) {
    return { archived: 0, attCount: 0, newestArchivedAt: 0, queue: Array.isArray(queue) ? queue : [] }
  }
  let archived = 0; let attCount = 0; let newestArchivedAt = 0; let consecutive = 0
  const existing = await findExistingMessageIds(queue.map(f => f.id))
  const next = []
  for (let i = 0; i < queue.length; i++) {
    const f = queue[i]
    const attempts = Number(f.attempts) || 0
    if (existing.has(f.id)) continue
    if (attempts >= MAX_ARCHIVE_RETRIES) { next.push(f); continue }
    const res = await archiveWithRetry(accId, provider, { id: f.id }, strip)
    if (res.reauth) return { archived, attCount, newestArchivedAt, queue, reauth: true }
    if (res.ok) {
      archived++
      attCount += res.result.attachmentCount
      if (res.result.receivedAt > newestArchivedAt) newestArchivedAt = res.result.receivedAt
      consecutive = 0
    } else {
      if (++consecutive >= CONSECUTIVE_ABORT) {
        return { archived, attCount, newestArchivedAt, queue: next.concat(queue.slice(i)), aborted: true }
      }
      next.push({ id: f.id, attempts: attempts + 1, error: res.error })
    }
  }
  return { archived, attCount, newestArchivedAt, queue: next }
}

function addFailures (queue, ids) {
  const have = new Set((queue || []).map(f => f.id))
  const out = (queue || []).slice()
  for (const id of ids) if (!have.has(id)) out.push({ id, attempts: 1 })
  return out
}

// ───────────────────────── per-folder scopes (Part B) ──────────────────────────
// Gmail → one cross-folder "all mail" scope. IMAP (Yahoo) has no global view, so we
// BACKFILL one scope per folder; the new-mail poll stays INBOX-only (getNewer takes no
// folder at the API layer, and new mail lands in the inbox anyway).
function scopeFilterFromFolders (foldersPref) {
  const raw = foldersPref ? String(foldersPref).trim() : ''
  if (!raw) return null
  const wanted = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  return wanted.length ? wanted : null
}

async function resolveScopes (account, foldersPref) {
  if ((account.provider || '') !== 'imap') return [{ key: ALL_SCOPE, labelIds: null, name: 'All Mail' }]
  let folders = []
  try {
    const r = await mail().listFolders({ connectionName: account.connectionName })
    folders = r.folders || []
  } catch (err) {
    if (mail().handleTokenExpired(err)) throw err
    return [{ key: 'INBOX', labelIds: ['INBOX'], name: 'INBOX' }]
  }
  const filter = scopeFilterFromFolders(foldersPref)
  const picked = !filter ? folders : folders.filter(f =>
    filter.includes(String(f.name || '').toLowerCase()) || filter.includes(String(f.id || '').toLowerCase()))
  const list = (picked.length ? picked : folders).map(f => ({ key: f.id, labelIds: [f.id], name: f.name || f.id }))
  return list.length ? list : [{ key: 'INBOX', labelIds: ['INBOX'], name: 'INBOX' }]
}

function readScopes (sync) { return (sync && sync.scopes && typeof sync.scopes === 'object') ? { ...sync.scopes } : {} }

/** Per-scope backfill cursor, migrating a legacy single-cursor account into '__all__'. */
function scopeState (sync, key) {
  const scopes = readScopes(sync)
  if (scopes[key]) return { page_token: '', complete: false, ...scopes[key] }
  if (key === ALL_SCOPE && ((sync.page_token || '') !== '' || truthy(sync.complete))) {
    return { page_token: sync.page_token || '', complete: truthy(sync.complete) }
  }
  return { page_token: '', complete: false }
}

/**
 * Run a single backup batch for one account: retry queued failures, then page ONE batch
 * of the first folder still backfilling (Gmail = single all-mail scope; IMAP = per folder).
 * @returns {object} { archived, attCount, complete, batchSeen } | { aborted:true } | { paused:true }
 */
export async function runBackupForAccount (account, options = {}) {
  const { batchSize = 50, stripAttachments = true, deleteOnServerDelete = false, folders = '', onProgress = () => {} } = options
  const accId = account.connectionName
  const provider = account.provider || 'gmail'

  const sync = (await getSyncStatus(accId)) || {}
  await upsertSyncStatus(accId, { status: 'running', last_error: '' })

  // Seed the (INBOX) incremental cursor once, so mail arriving during backfill is recoverable.
  if (!sync.sync_token) {
    try {
      const seed = await mail().getNewer({ connectionName: accId })
      sync.sync_token = seed.nextToken || ''
      await upsertSyncStatus(accId, { sync_token: sync.sync_token })
    } catch (err) {
      if (mail().handleTokenExpired(err)) return { aborted: true }
      console.warn('Could not seed incremental cursor', err)
    }
  }

  let scopes
  try { scopes = await resolveScopes(account, folders) } catch (err) { return { aborted: true } }

  // Every scope complete → incremental (new-mail) mode; `complete` must persist.
  if (scopes.every(s => scopeState(sync, s.key).complete)) {
    return runIncrementalForAccount(accId, provider, sync, { stripAttachments, deleteOnServerDelete, onProgress })
  }

  let archived = 0; let attCount = 0; let newestArchivedAt = 0
  let queue = Array.isArray(sync.failed) ? sync.failed : []

  // 1) retry the persistent failure queue first
  const drained = await drainFailedQueue(accId, provider, stripAttachments, queue)
  archived += drained.archived; attCount += drained.attCount
  newestArchivedAt = Math.max(newestArchivedAt, drained.newestArchivedAt)
  queue = drained.queue

  // 2) pick the first folder still needing backfill
  let target = null
  for (const s of scopes) { if (!scopeState(sync, s.key).complete) { target = s; break } }

  if (drained.reauth) {
    await commitBackfill(accId, sync, { scopes: readScopes(sync), archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: false, status: 'error' })
    return { aborted: true }
  }
  if (drained.aborted || !target) {
    const acctComplete = !target
    await commitBackfill(accId, sync, { scopes: readScopes(sync), archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: acctComplete, status: acctComplete ? 'idle' : 'paused', last_error: drained.aborted ? PAUSE_MSG : '' })
    return { archived, attCount, complete: acctComplete, batchSeen: 0, paused: !!drained.aborted }
  }

  // 3) page one batch of the target folder
  const st = scopeState(sync, target.key)
  let listRes
  try {
    listRes = await mail().listMessages({
      connectionName: accId,
      limit: batchSize,
      pageToken: st.page_token || undefined,
      labelIds: target.labelIds || undefined
    })
  } catch (err) {
    if (mail().handleTokenExpired(err)) {
      await commitBackfill(accId, sync, { scopes: readScopes(sync), archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: false, status: 'error' })
      return { aborted: true }
    }
    await commitBackfill(accId, sync, { scopes: readScopes(sync), archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: false, status: 'error', last_error: err.message })
    throw err
  }

  const messages = listRes.messages || []
  const nextPageToken = listRes.nextPageToken || null
  onProgress({ phase: 'listed', total: messages.length, done: 0 })
  const existing = await findExistingMessageIds(messages.map(m => m.id))

  const proc = await archiveMetaList(accId, provider, messages, stripAttachments, existing, onProgress)
  archived += proc.archived; attCount += proc.attCount
  newestArchivedAt = Math.max(newestArchivedAt, proc.newestArchivedAt)

  const newScopes = readScopes(sync)

  if (proc.reauth) {
    newScopes[target.key] = { page_token: st.page_token || '', complete: st.complete }
    await commitBackfill(accId, sync, { scopes: newScopes, archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: false, status: 'error' })
    return { aborted: true }
  }
  if (proc.aborted) {
    newScopes[target.key] = { page_token: st.page_token || '', complete: st.complete }
    await commitBackfill(accId, sync, { scopes: newScopes, archived, attCount, newestArchivedAt, queue, batchOldest: null, complete: false, status: 'paused', last_error: PAUSE_MSG })
    return { archived, attCount, complete: false, batchSeen: messages.length, paused: true }
  }

  // clean page: advance the scope cursor, queue survivors, roll up oldest-seen
  queue = addFailures(queue, proc.newFailures)
  const scopeComplete = !nextPageToken
  newScopes[target.key] = { page_token: nextPageToken || '', complete: scopeComplete }
  let bo = Infinity
  for (const m of messages) { const t = Number(m.receivedAt || 0); if (t > 0 && t < bo) bo = t }
  const batchOldest = bo < Infinity ? bo : null
  const acctComplete = scopes.every(s => (newScopes[s.key] || scopeState(sync, s.key)).complete)

  await commitBackfill(accId, sync, {
    scopes: newScopes, archived, attCount, newestArchivedAt, queue, batchOldest,
    complete: acctComplete, status: acctComplete ? 'idle' : 'paused', last_error: ''
  })
  return { archived, attCount, complete: acctComplete, batchSeen: messages.length }
}

/** Persist a backfill result. Counts ADDED to totals; oldest/newest move safely only. */
async function commitBackfill (accId, sync, f) {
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
  await upsertSyncStatus(accId, fields)
}

/**
 * Incremental pass for an already-complete account: archive only NEW messages.
 * Uses getNewer() with the stored sync_token cursor. Never walks the whole mailbox
 * and never clears `complete`, so a finished backup stays finished.
 *
 * Two robustness fixes over the naive version:
 *  - DRAIN: getNewer() returns at most a page of changes per call. We loop on its
 *    nextToken until a call comes back empty, so a large backlog is caught up in a
 *    single run instead of one page per run.
 *  - EXPIRED → CATCH-UP: when the provider's delta window has elapsed, we do NOT just
 *    re-seed from "now" (that silently drops every message that arrived during the
 *    gap). Instead we page listMessages newest-first and archive anything missing,
 *    stopping at the first fully-archived page — then re-seed the cursor.
 */
async function runIncrementalForAccount (accId, provider, sync, { stripAttachments, deleteOnServerDelete, onProgress }) {
  // First time going incremental: seed the cursor (no gap to recover — we just finished
  // the backward walk), archive nothing.
  if (!sync.sync_token) {
    try {
      const seed = await mail().getNewer({ connectionName: accId })
      await upsertSyncStatus(accId, { sync_token: seed.nextToken || '', complete: true, status: 'idle', last_synced_at: Date.now(), last_error: '' })
      return { archived: 0, attCount: 0, complete: true, batchSeen: 0, incremental: true }
    } catch (err) { if (mail().handleTokenExpired(err)) return { aborted: true }; throw err }
  }

  let archived = 0; let attCount = 0; let newestArchivedAt = 0; let seen = 0; let expired = false
  let token = sync.sync_token
  let queue = Array.isArray(sync.failed) ? sync.failed : []

  try {
    // Retry queued failures first (recovers gaps left by earlier transient errors).
    const drained = await drainFailedQueue(accId, provider, stripAttachments, queue)
    archived += drained.archived; attCount += drained.attCount
    newestArchivedAt = Math.max(newestArchivedAt, drained.newestArchivedAt)
    queue = drained.queue
    if (drained.reauth) { await commitIncr(accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'error' }); return { aborted: true } }

    // DRAIN loop — keep pulling pages of changes until one comes back empty.
    const MAX_DRAIN_PAGES = 50  // safety backstop
    for (let page = 0; page < MAX_DRAIN_PAGES; page++) {
      const res = await mail().getNewer({ connectionName: accId, lastToken: token })
      if (res.expired) { expired = true; break }

      const added = (res.changes || [])
        .filter(c => c.type === 'messageAdded' && c.message)
        .map(c => c.message)
      seen += added.length

      const existing = await findExistingMessageIds(added.map(m => m.id))
      const proc = await archiveMetaList(accId, provider, added, stripAttachments, existing, onProgress)
      archived += proc.archived; attCount += proc.attCount
      newestArchivedAt = Math.max(newestArchivedAt, proc.newestArchivedAt)
      if (proc.reauth) { await commitIncr(accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'error' }); return { aborted: true } }

      // Reflect moves + deletes for already-archived messages in the same page of changes.
      await applyMetadataChanges(accId, res.changes || [], { deleteOnServerDelete })

      if (proc.aborted) {
        await commitIncr(accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'paused', last_error: PAUSE_MSG })
        return { archived, attCount, complete: true, batchSeen: seen, incremental: true, paused: true }
      }

      queue = addFailures(queue, proc.newFailures)
      token = res.nextToken || token
      if (!res.changes || res.changes.length === 0) break
    }

    // Window elapsed — recover the gap by scanning recent mail, then re-seed the cursor.
    if (expired) {
      const caught = await catchUpNewMail(accId, provider, stripAttachments, queue, onProgress)
      archived += caught.archived || 0
      attCount += caught.attCount || 0
      if ((caught.newestArchivedAt || 0) > newestArchivedAt) newestArchivedAt = caught.newestArchivedAt
      queue = caught.queue
      if (caught.reauth) { await commitIncr(accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'error' }); return { aborted: true } }
      const seed = await mail().getNewer({ connectionName: accId })
      token = seed.nextToken || ''
    }

    await commitIncr(accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'idle', last_error: '' })
    return { archived, attCount, complete: true, batchSeen: seen, incremental: true, expired }
  } catch (err) {
    if (mail().handleTokenExpired(err)) return { aborted: true }
    await commitIncr(accId, sync, { token, archived, attCount, newestArchivedAt, queue, status: 'error', last_error: err.message })
    throw err
  }
}

/** Persist an incremental result. `complete` stays true; status set only when given. */
async function commitIncr (accId, sync, f) {
  const fields = {
    sync_token: f.token || sync.sync_token || '',
    complete: true,
    messages_archived: (Number(sync.messages_archived) || 0) + (f.archived || 0),
    attachments_archived: (Number(sync.attachments_archived) || 0) + (f.attCount || 0),
    last_synced_at: Date.now(),
    newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, f.newestArchivedAt || 0),
    failed: f.queue || []
  }
  if (f.status !== undefined) fields.status = f.status
  if (f.last_error !== undefined) fields.last_error = f.last_error
  await upsertSyncStatus(accId, fields)
}

/**
 * Reflect non-add provider changes onto already-archived records:
 *  - labelAdded / labelRemoved → update the record's `folders` (a mailbox move).
 *  - messageDeleted → flag provider_deleted (keep the local copy), OR delete the local
 *    copy entirely when the user enabled "Delete locally if deleted on server".
 * These are pure DB writes (no mail() calls), so a failure can't expire a token — we log
 * and move on. The messages_archived counter is NOT adjusted here: the Status page
 * reconciles it from the collection (reconcileAccountCounts), so a local delete is
 * reflected in the count on next view, and a flagged delete still counts (copy kept).
 */
async function applyMetadataChanges (accId, changes, { deleteOnServerDelete }) {
  for (const c of changes) {
    if (!c || !c.messageId) continue // messageAdded carries `message`, not `messageId`
    try {
      if (c.type === 'labelAdded') await applyFolderChange(accId, c.messageId, c.labels, true)
      else if (c.type === 'labelRemoved') await applyFolderChange(accId, c.messageId, c.labels, false)
      else if (c.type === 'messageDeleted') {
        if (deleteOnServerDelete) await deleteLocalCompletely(accId, c.messageId)
        else await flagProviderDeleted(accId, c.messageId)
      }
    } catch (err) {
      console.warn('Could not apply provider change', c.type, c.messageId, err)
    }
  }
}

/**
 * Gap-recovery scan for an already-complete account whose incremental cursor expired.
 * Pages listMessages newest-first and archives anything not already in the archive,
 * stopping as soon as an entire page is already archived (we've reached known mail) or
 * a safety cap is hit. Because the account is complete, every OLDER message is already
 * held, so a fully-archived page means there is nothing newer left to fetch.
 * @returns {object} { archived, attCount, newestArchivedAt } or { aborted:true }
 */
async function catchUpNewMail (accId, provider, stripAttachments, queue, onProgress) {
  const MAX_PAGES = 20
  const PAGE = 50
  let pageToken
  let archived = 0
  let attCount = 0
  let newestArchivedAt = 0

  for (let page = 0; page < MAX_PAGES; page++) {
    const listRes = await mail().listMessages({ connectionName: accId, limit: PAGE, pageToken })
    const messages = listRes.messages || []
    if (!messages.length) break

    const existing = await findExistingMessageIds(messages.map(m => m.id))
    const proc = await archiveMetaList(accId, provider, messages, stripAttachments, existing, onProgress)
    archived += proc.archived
    attCount += proc.attCount
    newestArchivedAt = Math.max(newestArchivedAt, proc.newestArchivedAt)
    if (proc.reauth) return { reauth: true, archived, attCount, newestArchivedAt, queue }
    if (!proc.aborted) queue = addFailures(queue, proc.newFailures)

    // A page that surfaced nothing new = we've reached already-known mail; everything
    // beyond is older and (since the account is complete) already archived.
    const newThisPage = proc.archived + proc.newFailures.length
    if (proc.aborted) break
    if (newThisPage === 0) break
    pageToken = listRes.nextPageToken
    if (!pageToken) break
  }

  return { archived, attCount, newestArchivedAt, queue }
}

/** Fetch, store, and index a single message. */
async function archiveOne (accId, provider, meta, stripAttachments) {
  const res = await mail().getMessage({ connectionName: accId, messageId: meta.id })
  const full = res.message || {}
  const attManifest = full.attachments || []

  // Structured, browsable folders: [connectionName]/YYYY-MM/...
  const receivedAt = Number(meta.receivedAt || full.receivedAt || 0)
  const month = monthFolder(receivedAt)
  const baseFolder = safeName(accId) + '/' + month            // e.g. gmailWork/2026-03
  const attFolder = baseFolder + '/' + safeName(meta.id)      // attachments sit beside the email id

  const strippedRefs = []
  const inlineAttachments = []
  let attBytes = 0   // sum of original attachment sizes (for total_size)

  for (const att of attManifest) {
    const buf = await mail().getAttachment({
      connectionName: accId,
      messageId: meta.id,
      attachmentId: att.id,
      filename: att.filename,
      mimeType: att.mimeType,
      responseType: 'arrayBuffer'
    })
    attBytes += (buf && buf.byteLength) || 0

    if (stripAttachments) {
      const fileName = safeName(att.id) + '__' + safeFileName(att.filename || 'attachment')
      const file = new File([buf], fileName, { type: att.mimeType || 'application/octet-stream' })
      // Option C: attachment metadata lives on the file record itself (no separate collection).
      const up = await freezr.upload(file, {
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
      strippedRefs.push({ file_ref: filePath, filename: att.filename, mime_type: att.mimeType, size: att.sizeBytes || buf?.byteLength || 0, cid: att.contentId || '' })
    } else {
      inlineAttachments.push({
        filename: att.filename,
        mimeType: att.mimeType,
        base64: arrayBufferToBase64(buf),
        cid: att.contentId || ''
      })
    }
  }

  const emlText = buildEml(full, meta, { strippedRefs, inlineAttachments })
  const emlName = safeName(meta.id) + '.eml'
  const emlFile = new File([emlText], emlName, { type: 'message/rfc822' })
  const emlUp = await freezr.upload(emlFile, {
    targetFolder: baseFolder,
    fileName: emlName,
    data: { kind: 'eml', message_id: meta.id, account_id: accId }
  })
  const emlPath = emlUp._id || emlUp.fileId || emlUp.path

  // Original email size ≈ body bytes + all attachment bytes.
  const bodyText = full.bodyText || ''
  const bodyHtml = full.bodyHtml || ''
  const totalSize = byteLength(bodyText) + byteLength(bodyHtml) + attBytes

  const from = full.from || meta.from || {}
  const to   = full.to   || meta.to   || []
  const cc   = full.cc   || meta.cc   || []
  const bcc  = full.bcc  || meta.bcc  || []
  const all  = collectAddresses(from, to, cc, bcc)

  // Quick-search index: unique words > 5 chars from subject + body text + sender names,
  // PLUS every full email address (lowercased) so the quick box finds people too.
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

  await writeMessageRecord(
    toMessageRecord(accId, provider, meta, full, emlPath, hasRealAttachments, {
      totalSize, searchWords, from, to, cc, bcc, all
    })
  )

  return { attachmentCount: stripAttachments ? strippedRefs.length : 0, receivedAt }
}

/** Dedupe + lowercase all addresses across from/to/cc/bcc. */
function collectAddresses (from, to, cc, bcc) {
  const seen = new Set()
  const all = []
  const pushAddr = (a) => {
    if (!a || !a.address) return
    const addr = String(a.address).toLowerCase()
    if (seen.has(addr)) return
    seen.add(addr)
    all.push(addr)
  }
  pushAddr(from)
  ;(to || []).forEach(pushAddr)
  ;(cc || []).forEach(pushAddr)
  ;(bcc || []).forEach(pushAddr)
  return all
}

/** Shape a messages-collection record from provider data. */
function toMessageRecord (accId, provider, meta, full, emlPath, hasAtt, extras = {}) {
  const from = extras.from || full.from || meta.from || {}
  const to   = extras.to   || full.to   || meta.to   || []
  const cc   = extras.cc   || full.cc   || meta.cc   || []
  const bcc  = extras.bcc  || full.bcc  || meta.bcc  || []
  const all  = extras.all  || collectAddresses(from, to, cc, bcc)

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