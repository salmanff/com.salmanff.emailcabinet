/**
 * sync.js — Backup orchestration. Pages one batch from a mail connection,
 * archives each message (EML + stripped attachments), and advances the cursor.
 * Shared by the Status page button and (later) the background job.
 */

import {
  getSyncStatus, upsertSyncStatus, findExistingMessageIds,
  writeMessageRecord
} from './syncData.js'
import {
  buildEml, safeName, safeFileName, monthFolder,
  arrayBufferToBase64, byteLength, htmlToText, extractSearchWords
} from './eml.js'

const mail = () => freezr.connections.mail

/**
 * Run a single backup batch for one account.
 * @param {object} account  From listAccounts() — needs connectionName, provider.
 * @param {object} options   { batchSize, stripAttachments, onProgress }
 * @returns {object} { archived, attCount, complete, batchSeen } or { aborted:true }
 */
export async function runBackupForAccount (account, options = {}) {
  const { batchSize = 50, stripAttachments = true, onProgress = () => {} } = options
  const accId = account.connectionName
  const provider = account.provider || 'gmail'

  const sync = (await getSyncStatus(accId)) || {}
  await upsertSyncStatus(accId, { status: 'running', last_error: '' })

  try {
    const listRes = await mail().listMessages({
      connectionName: accId,
      limit: batchSize,
      pageToken: sync.page_token || undefined
    })
    const messages = listRes.messages || []
    const nextPageToken = listRes.nextPageToken || null

    onProgress({ phase: 'listed', total: messages.length, done: 0 })

    const existing = await findExistingMessageIds(messages.map(m => m.id))

    let archived = 0
    let attCount = 0
    let done = 0

    for (const meta of messages) {
      done++
      if (!existing.has(meta.id)) {
        try {
          const r = await archiveOne(accId, provider, meta, stripAttachments)
          archived++
          attCount += r.attachmentCount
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
      last_synced_at: Date.now(),
      last_error: '',
      oldest_archived_at: newOldest < Infinity ? newOldest : (sync.oldest_archived_at || 0)
    })

    return { archived, attCount, complete, batchSeen: messages.length }
  } catch (err) {
    if (mail().handleTokenExpired(err)) return { aborted: true }
    await upsertSyncStatus(accId, { status: 'error', last_error: err.message })
    throw err
  }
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
          title: '',
          description: ''
        }
      })
      const filePath = up._id || up.fileId || up.path
      strippedRefs.push({ file_ref: filePath, filename: att.filename, mime_type: att.mimeType })
    } else {
      inlineAttachments.push({
        filename: att.filename,
        mimeType: att.mimeType,
        base64: arrayBufferToBase64(buf)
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

  await writeMessageRecord(
    toMessageRecord(accId, provider, meta, full, emlPath, attManifest.length > 0, {
      totalSize, searchWords, from, to, cc, bcc, all
    })
  )

  return { attachmentCount: stripAttachments ? strippedRefs.length : 0 }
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