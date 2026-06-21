/**
 * syncData.js — All freezr database access for the backup engine.
 * Keeps DB shape decisions in one place so sync.js and the future job stay thin.
 */

const PREFS_ID = 'user_prefs'

/** Stable, upsertable id for a per-account sync_status record. */
function syncId (accountId) {
  return 'sync_' + String(accountId).replace(/[^a-zA-Z0-9_-]/g, '_')
}

// ── Preferences ───────────────────────────────────────────────────────────────
export async function loadPrefs () {
  try {
    return (await freezr.read('prefs', PREFS_ID)) || {}
  } catch (err) {
    if (err.status !== 404) console.warn('loadPrefs failed', err)
    return {}
  }
}

// ── Sync status ───────────────────────────────────────────────────────────────
export async function listSyncStatus () {
  return await freezr.query('sync_status', {})
}

export async function getSyncStatus (accountId) {
  try {
    return await freezr.read('sync_status', syncId(accountId))
  } catch (err) {
    return null
  }
}

/** Merge-and-upsert so we never clobber unrelated fields. */
export async function upsertSyncStatus (accountId, fields) {
  const existing = (await getSyncStatus(accountId)) || {}
  const merged = { ...existing, ...fields, account_id: accountId }
  delete merged._id
  delete merged._date_modified
  return await freezr.create('sync_status', merged, {
    data_object_id: syncId(accountId),
    upsert: true
  })
}

export async function setAccountEnabled (accountId, enabled) {
  return await upsertSyncStatus(accountId, { enabled: !!enabled })
}

// ── Messages / attachments ─────────────────────────────────────────────────────
/** Return a Set of message_ids already archived (code-enforced dedup). */
export async function findExistingMessageIds (ids) {
  if (!ids || !ids.length) return new Set()
  const rows = await freezr.query('messages',
    { message_id: { $in: ids } },
    { count: ids.length })
  return new Set((rows || []).map(r => r.message_id))
}

export async function writeMessageRecord (rec) {
  // message_id is a normal field — never the _id (freezr assigns _id).
  return await freezr.create('messages', rec)
}

export async function writeAttachmentRecord (rec) {
  return await freezr.create('attachments', rec)
}

// ── Stats (approximate; capped for performance) ────────────────────────────────
const STAT_CAP = 5000

export async function countMessages () {
  const rows = await freezr.query('messages', {}, { count: STAT_CAP })
  return rows.length >= STAT_CAP ? STAT_CAP + '+' : rows.length
}

/** Cheap existence check used by onboarding — does the archive hold anything yet? */
export async function hasArchivedMessages () {
  const rows = await freezr.query('messages', {}, { count: 1 })
  return (rows || []).length > 0
}

export async function countAttachments () {
  const rows = await freezr.query('files', { kind: 'attachment' }, { count: STAT_CAP })
  return rows.length >= STAT_CAP ? STAT_CAP + '+' : rows.length
}