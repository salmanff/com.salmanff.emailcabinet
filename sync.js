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

/**
 * Run a single backup batch for one account.
 * @param {object} account  From listAccounts() — needs connectionName, provider.
 * @param {object} options   { batchSize, stripAttachments, onProgress }
 * @returns {object} { archived, attCount, complete, batchSeen } or { aborted:true }
 */
export async function runBackupForAccount (account, options = {}) {
  const { batchSize = 50, stripAttachments = true, deleteOnServerDelete = false, onProgress = () => {} } = options
  const accId = account.connectionName
  const provider = account.provider || 'gmail'

  const sync = (await getSyncStatus(accId)) || {}
  await upsertSyncStatus(accId, { status: 'running', last_error: '' })

  // Once the backward walk has reached the end of history, the archive is COMPLETE:
  // there can never be an older message to fetch. From then on we only pull NEW mail
  // via incremental sync, and `complete` must persist (never get recomputed below).
  if (truthy(sync.complete)) {
    return runIncrementalForAccount(accId, provider, sync, { stripAttachments, deleteOnServerDelete, onProgress })
  }

  // Counters live OUTSIDE the try so the finally can flush them even when the batch
  // exits early (mid-batch token expiry). Rows are written one-by-one as we go, so a
  // lost increment would leave the collection ahead of the counter (the drift bug).
  let archived = 0
  let attCount = 0
  let newestArchivedAt = 0  // max received_at of messages actually archived this batch
  let countsPersisted = false  // set once any path has committed `archived`/`attCount`

  try {
    // Seed the incremental cursor at the START of the very first backup run, so any mail
    // that arrives DURING the (possibly multi-run) backward walk is captured once we switch
    // to incremental mode. getNewer() with no lastToken returns a baseline token only.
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

    const listRes = await mail().listMessages({
      connectionName: accId,
      limit: batchSize,
      pageToken: sync.page_token || undefined
    })
    const messages = listRes.messages || []
    const nextPageToken = listRes.nextPageToken || null

    onProgress({ phase: 'listed', total: messages.length, done: 0 })

    const existing = await findExistingMessageIds(messages.map(m => m.id))

    let done = 0

    for (const meta of messages) {
      done++
      if (!existing.has(meta.id)) {
        try {
          const r = await archiveOne(accId, provider, meta, stripAttachments)
          archived++
          attCount += r.attachmentCount
          if (r.receivedAt > newestArchivedAt) newestArchivedAt = r.receivedAt
        } catch (err) {
          if (mail().handleTokenExpired(err)) return { aborted: true }
          console.warn('Failed to archive message', meta.id, err)
        }
      }
      onProgress({ phase: 'archiving', total: messages.length, done })
    }

    const complete = !nextPageToken

    // Track the oldest receivedAt seen in this batch (covers new + already-archived messages)
    let batchOldest = Infinity
    for (const m of messages) {
      const t = Number(m.receivedAt || 0)
      if (t > 0 && t < batchOldest) batchOldest = t
    }
    const prevOldest = Number(sync.oldest_archived_at) || Infinity
    const newOldest = batchOldest < prevOldest ? batchOldest : prevOldest

    await upsertSyncStatus(accId, {
      page_token: nextPageToken || '',
      complete,
      status: complete ? 'idle' : 'paused',
      messages_archived: (Number(sync.messages_archived) || 0) + archived,
      attachments_archived: (Number(sync.attachments_archived) || 0) + attCount,
      // last_synced_at is the WALL-CLOCK time of this run (when we last checked the
      // server) — deliberately distinct from newest_archived_at (the received date of
      // the most recent email we actually hold), so a run that finds nothing new can't
      // masquerade as fresh content. The Status page shows both side by side.
      last_synced_at: Date.now(),
      newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, newestArchivedAt),
      last_error: '',
      oldest_archived_at: newOldest < Infinity ? newOldest : (sync.oldest_archived_at || 0)
    })
    countsPersisted = true

    return { archived, attCount, complete, batchSeen: messages.length }
  } catch (err) {
    if (mail().handleTokenExpired(err)) return { aborted: true } // counts flushed in finally
    await upsertSyncStatus(accId, {
      status: 'error',
      last_error: err.message,
      messages_archived: (Number(sync.messages_archived) || 0) + archived,
      attachments_archived: (Number(sync.attachments_archived) || 0) + attCount,
      newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, newestArchivedAt),
      last_synced_at: Date.now()
    })
    countsPersisted = true
    throw err
  } finally {
    // Safety net: if the batch wrote rows but neither the success nor error upsert
    // committed the counters (e.g. a mid-batch token-expiry `return`), persist them
    // now so the running total can't fall behind the collection. Cursor/complete are
    // deliberately left untouched — only the next clean run advances those.
    if (!countsPersisted && (archived || attCount)) {
      try {
        await upsertSyncStatus(accId, {
          messages_archived: (Number(sync.messages_archived) || 0) + archived,
          attachments_archived: (Number(sync.attachments_archived) || 0) + attCount,
          newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, newestArchivedAt),
          last_synced_at: Date.now()
        })
      } catch (e) { console.warn('Could not flush archive counters', e) }
    }
  }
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
  // Counters declared outside the try so the finally can flush them on an early exit
  // (mid-batch token expiry / catch-up abort) — same drift fix as the backward walk.
  let archived = 0
  let attCount = 0
  let newestArchivedAt = 0
  let countsPersisted = false

  try {
    // First time going incremental: seed the cursor. getNewer() with no lastToken
    // returns changes:[] plus a fresh nextToken to start from. No gap to recover here
    // (we just finished the backward walk), so nothing is archived.
    if (!sync.sync_token) {
      const seed = await mail().getNewer({ connectionName: accId })
      await upsertSyncStatus(accId, {
        sync_token: seed.nextToken || '',
        complete: true,
        status: 'idle',
        last_synced_at: Date.now(),
        last_error: ''
      })
      countsPersisted = true
      return { archived: 0, attCount: 0, complete: true, batchSeen: 0, incremental: true }
    }

    let seen = 0
    let expired = false
    let token = sync.sync_token

    // DRAIN loop — keep pulling pages of changes until one comes back empty.
    const MAX_DRAIN_PAGES = 50  // safety backstop (≈ MAX_DRAIN_PAGES × page size messages)
    for (let page = 0; page < MAX_DRAIN_PAGES; page++) {
      const res = await mail().getNewer({ connectionName: accId, lastToken: token })

      if (res.expired) { expired = true; break }

      const added = (res.changes || [])
        .filter(c => c.type === 'messageAdded' && c.message)
        .map(c => c.message)
      seen += added.length

      const existing = await findExistingMessageIds(added.map(m => m.id))
      onProgress({ phase: 'archiving', total: added.length, done: 0 })
      let done = 0
      for (const meta of added) {
        done++
        if (!existing.has(meta.id)) {
          try {
            const r = await archiveOne(accId, provider, meta, stripAttachments)
            archived++
            attCount += r.attachmentCount
            if (r.receivedAt > newestArchivedAt) newestArchivedAt = r.receivedAt
          } catch (err) {
            if (mail().handleTokenExpired(err)) return { aborted: true } // counts flushed in finally
            console.warn('Failed to archive message', meta.id, err)
          }
        }
        onProgress({ phase: 'archiving', total: added.length, done })
      }

      // Reflect moves + deletes for already-archived messages in the same page of changes.
      await applyMetadataChanges(accId, res.changes || [], { deleteOnServerDelete })

      token = res.nextToken || token
      // Caught up: the provider returned no further changes for this cursor.
      if (!res.changes || res.changes.length === 0) break
    }

    // Window elapsed — recover the gap by scanning recent mail, then re-seed the cursor.
    if (expired) {
      const caught = await catchUpNewMail(accId, provider, { stripAttachments, onProgress })
      // Always fold in whatever catch-up archived, even on abort — those rows are
      // already written, so the finally must count them.
      archived += caught.archived || 0
      attCount += caught.attCount || 0
      if ((caught.newestArchivedAt || 0) > newestArchivedAt) newestArchivedAt = caught.newestArchivedAt
      if (caught.aborted) return { aborted: true } // counts flushed in finally
      const seed = await mail().getNewer({ connectionName: accId })
      token = seed.nextToken || ''
    }

    await upsertSyncStatus(accId, {
      sync_token: token || sync.sync_token || '',
      complete: true,
      status: 'idle',
      messages_archived: (Number(sync.messages_archived) || 0) + archived,
      attachments_archived: (Number(sync.attachments_archived) || 0) + attCount,
      last_synced_at: Date.now(),
      newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, newestArchivedAt),
      // Recovery (if the window had expired) is silent — newest_archived_at advancing is
      // the visible signal. Don't leave an "error" behind for a run that succeeded.
      last_error: ''
    })
    countsPersisted = true

    return { archived, attCount, complete: true, batchSeen: seen, incremental: true, expired }
  } catch (err) {
    if (mail().handleTokenExpired(err)) return { aborted: true } // counts flushed in finally
    await upsertSyncStatus(accId, {
      status: 'error',
      last_error: err.message,
      messages_archived: (Number(sync.messages_archived) || 0) + archived,
      attachments_archived: (Number(sync.attachments_archived) || 0) + attCount,
      newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, newestArchivedAt),
      last_synced_at: Date.now()
    })
    countsPersisted = true
    throw err
  } finally {
    // Same safety net as the backward walk: flush archived counts if an early `return`
    // bypassed both the success and error upserts. `complete` stays true regardless —
    // this function never clears it.
    if (!countsPersisted && (archived || attCount)) {
      try {
        await upsertSyncStatus(accId, {
          messages_archived: (Number(sync.messages_archived) || 0) + archived,
          attachments_archived: (Number(sync.attachments_archived) || 0) + attCount,
          newest_archived_at: Math.max(Number(sync.newest_archived_at) || 0, newestArchivedAt),
          last_synced_at: Date.now()
        })
      } catch (e) { console.warn('Could not flush archive counters', e) }
    }
  }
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
async function catchUpNewMail (accId, provider, { stripAttachments, onProgress }) {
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
    let newThisPage = 0
    let done = 0
    onProgress({ phase: 'archiving', total: messages.length, done: 0 })
    for (const meta of messages) {
      done++
      if (!existing.has(meta.id)) {
        newThisPage++
        try {
          const r = await archiveOne(accId, provider, meta, stripAttachments)
          archived++
          attCount += r.attachmentCount
          if (r.receivedAt > newestArchivedAt) newestArchivedAt = r.receivedAt
        } catch (err) {
          // Return partial counts on abort — these rows are written; the caller folds
          // them into its total so the finally-flush counts them.
          if (mail().handleTokenExpired(err)) return { aborted: true, archived, attCount, newestArchivedAt }
          console.warn('Failed to archive message (catch-up)', meta.id, err)
        }
      }
      onProgress({ phase: 'archiving', total: messages.length, done })
    }

    // A page with no new messages = we've reached already-known mail. Everything
    // beyond is older and (since the account is complete) already archived.
    if (newThisPage === 0) break
    pageToken = listRes.nextPageToken
    if (!pageToken) break
  }

  return { archived, attCount, newestArchivedAt }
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