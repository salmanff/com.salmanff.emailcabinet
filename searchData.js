/**
 * searchData.js — Query building and freezr DB access for the search page.
 */

export const PAGE_SIZE = 50

/**
 * Detect a token-expiry signal WITHOUT redirecting. The search page reads archived mail
 * from freezr storage, so an expired connection must never navigate the user away — we
 * surface a banner instead. (handleTokenExpired() auto-redirects; we deliberately avoid it.)
 */
export function isTokenExpired (err) {
  if (!err) return false
  const body = err.body || {}
  const code = err.code || body.error || ''
  const msg = String(err.message || '')
  return code === 'token_expired' ||
    /token[_\s-]?expired/i.test(msg) ||
    /token[_\s-]?expired/i.test(JSON.stringify(body))
}

/** Load connected mail accounts. Returns array of account objects. Never redirects. */
export async function loadAccounts () {
  try {
    const res = await freezr.connections.mail.listAccounts()
    return res.accounts || []
  } catch (err) {
    console.warn('Could not load accounts for search filter', err)
    return []
  }
}

/**
 * Load an account's folders/labels for readable mailbox names. Returns
 * { names: { labelId: name }, expired: boolean }. On a token-expired connection it
 * reports expired:true (so the page can show a banner) rather than redirecting away —
 * archived mail still renders without a live connection.
 */
export async function loadFolders (accountId) {
  try {
    const res = await freezr.connections.mail.listFolders({ connectionName: accountId })
    const map = {}
    ;(res.folders || []).forEach(f => { if (f && f.id) map[f.id] = f.name || f.id })
    return { names: map, expired: false }
  } catch (err) {
    const expired = isTokenExpired(err)
    if (!expired) console.warn('Could not load folders for', accountId, err)
    return { names: {}, expired }
  }
}

/**
 * Build a MongoDB query from the search form values.
 * NOTE: received_at and total_size filters require manual indexes on those fields
 * in your storage backend for reliable performance.
 */
/**
 * @param {object} params
 * @param {string[]|null} params.accounts  Selected account IDs; null/empty means all.
 * @param {string[]|null} params.allAccounts  Full list of account IDs (used to detect "all selected").
 */
export function buildQuery ({ words, olderThan, newerThan, largerThan, accounts, allAccounts, onServerOnly }) {
  const conditions = []

  // Account filter — only add when a strict subset is selected.
  if (accounts && accounts.length > 0 &&
      allAccounts && accounts.length < allAccounts.length) {
    conditions.push({ account_id: { $in: accounts } })
  }

  // "Still on the mail server" — exclude records flagged as deleted on the provider.
  // $ne: true also matches records where the field is absent. NOTE: provider_deleted is
  // not a reliably-indexed field, so backends that enforce indexing need a manual index.
  if (onServerOnly) {
    conditions.push({ provider_deleted: { $ne: true } })
  }

  if (words) {
    const terms = words.trim().toLowerCase().split(/\s+/).filter(Boolean)
    terms.forEach(t => conditions.push({ search_words: t }))
  }

  if (olderThan || newerThan) {
    const dateCond = {}
    if (olderThan)  dateCond.$lt = olderThan   // ms timestamp
    if (newerThan)  dateCond.$gt = newerThan
    conditions.push({ received_at: dateCond })
  }

  if (largerThan != null && largerThan > 0) {
    conditions.push({ total_size: { $gt: largerThan } })
  }

  if (conditions.length === 0) return {}
  if (conditions.length === 1) return conditions[0]
  return { $and: conditions }
}

/**
 * Run a paged messages query. Returns array of records.
 * Sorted by received_at (newest first) — i.e. the date the email was RECEIVED,
 * not when it happened to be archived. _date_modified is archive time, which the
 * backfill writes roughly in reverse-received order, so it must NOT be used here.
 * NOTE: sorting (and the $lt/$gt date / total_size range filters in buildQuery)
 * require a manual index on `received_at` (and `total_size`) for the messages
 * table on backends that enforce indexing — otherwise they are silently ignored.
 */
export async function queryMessages (query, skip) {
  return await freezr.query('messages', query, {
    sort:  { received_at: -1 },
    count: PAGE_SIZE,
    skip
  })
}

// Full local delete (message record + EML file + stripped attachment files) lives in the
// sync data layer; re-export it so the search page removes a message cleanly instead of
// orphaning its files. Takes (accountId, messageId) — NOT the record _id.
export { deleteLocalCompletely } from './syncData.js'

/**
 * Trash a message on the mail server.
 * Requires write scope on the use_mail permission and a readwrite connection.
 */
export async function trashOnServer (accountId, messageId) {
  return await freezr.connections.mail.trashMessage({
    connectionName: accountId,
    messageId
  })
}

/** Mark the local archive record as deleted-on-server so the distinction survives a refresh. */
export async function markProviderDeleted (id) {
  return await freezr.updateFields('messages', id, { provider_deleted: true })
}

// ── Message detail (modal) ──────────────────────────────────────────────────────
/**
 * Fetch the archived .eml text for a message straight from freezr storage.
 * Same-origin file URL — no mail-server round-trip — so it works for messages
 * that have since been deleted on the server too. Throws on a non-OK response.
 * Private userfiles need a fileToken on the URL (the cookie path is retired),
 * so the URL is minted per fetch via tokenizedFileUrl.
 */
export async function fetchEmlText (emlPath) {
  if (!emlPath) throw new Error('No archived copy on file')
  const url = await freezr.utils.tokenizedFileUrl(emlPath)
  if (!url) throw new Error('No archived copy on file')
  const res = await fetch(url)
  if (!res.ok) throw new Error('Could not load archived email (' + res.status + ')')
  return await res.text()
}

/**
 * Fallback attachment lookup: list archived attachment file records for a message.
 * Used only if the .eml can't be read/parsed. NOTE: filters on message_id/account_id —
 * backends that enforce indexing need a manual index on those `files` fields.
 */
export async function listLocalAttachments (messageId, accountId) {
  try {
    const rows = await freezr.query('files', {
      kind: 'attachment',
      message_id: messageId,
      account_id: accountId
    })
    return rows || []
  } catch (err) {
    console.warn('Could not load local attachments', err)
    return []
  }
}