/**
 * searchData.js — Query building and freezr DB access for the search page.
 */

export const PAGE_SIZE = 50

/** Load connected mail accounts. Returns array of account objects. */
export async function loadAccounts () {
  try {
    const res = await freezr.connections.mail.listAccounts()
    return res.accounts || []
  } catch (err) {
    if (freezr.connections.mail.handleTokenExpired(err)) return []
    console.warn('Could not load accounts for search filter', err)
    return []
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
export function buildQuery ({ words, olderThan, newerThan, largerThan, accounts, allAccounts }) {
  const conditions = []

  // Account filter — only add when a strict subset is selected
  if (accounts && accounts.length > 0 &&
      allAccounts && accounts.length < allAccounts.length) {
    conditions.push({ account_id: { $in: accounts } })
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

/** Run a paged messages query. Returns array of records. */
export async function queryMessages (query, skip) {
  return await freezr.query('messages', query, {
    sort:  { _date_modified: -1 },
    count: PAGE_SIZE,
    skip
  })
}

/** Delete a single message record from the local archive. */
export async function deleteLocalMessage (id) {
  return await freezr.delete('messages', id)
}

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