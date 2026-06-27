/**
 * searchUi.js — DOM rendering helpers for the search page.
 */

function escHtml (str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Tolerant boolean read (records may store booleans as real bools or 'true'/'false' strings). */
function isTrue (v) {
  return v === true || v === 'true'
}

/** Render one address ({address,name} or string) as a short, escaped display name. */
function fmtAddr (a) {
  if (!a) return ''
  if (typeof a === 'string') return escHtml(a)
  return a.name ? escHtml(a.name) : escHtml(a.address || '')
}

/** Render an address (or list) as a comma-separated, escaped string of display names. */
function fmtAddrList (list) {
  if (!list) return ''
  if (!Array.isArray(list)) list = [list]
  return list.map(fmtAddr).filter(Boolean).join(', ')
}

// Friendly names for Gmail's system label IDs (used as a fallback / override of the
// connection's own folder list, whose system entries are often just the raw id).
const SYSTEM_LABEL_NAMES = {
  INBOX: 'Inbox', SENT: 'Sent', DRAFT: 'Drafts', DRAFTS: 'Drafts',
  TRASH: 'Trash', SPAM: 'Spam',
  CATEGORY_PERSONAL: 'Personal', CATEGORY_SOCIAL: 'Social',
  CATEGORY_PROMOTIONS: 'Promotions', CATEGORY_UPDATES: 'Updates',
  CATEGORY_FORUMS: 'Forums'
}
// Status flags, not mailboxes — never shown as folder chips.
const HIDDEN_LABELS = new Set(['UNREAD', 'STARRED', 'IMPORTANT'])

function prettyFolder (id, nameMap) {
  if (SYSTEM_LABEL_NAMES[id]) return SYSTEM_LABEL_NAMES[id]
  if (nameMap && nameMap[id]) return nameMap[id]
  return id
}

/**
 * The distinct, readable mailbox/folder names a message lives in (status flags removed).
 * @param {string[]} folders  Label IDs stored on the record (msg.folders).
 * @param {object|null} nameMap  Optional { labelId: name } map (from listFolders).
 * @returns {string[]}
 */
export function folderDisplayNames (folders, nameMap) {
  if (!Array.isArray(folders) || !folders.length) return []
  const seen = new Set()
  const out = []
  folders.forEach(f => {
    if (!f || HIDDEN_LABELS.has(f)) return
    const name = prettyFolder(f, nameMap)
    if (seen.has(name)) return
    seen.add(name)
    out.push(name)
  })
  return out
}

/**
 * Render the mailboxes/folders a message lives in as chips.
 * @param {string[]} folders  Label IDs stored on the record (msg.folders).
 * @param {object|null} nameMap  Optional { labelId: name } map (from listFolders).
 */
export function folderLabelsHtml (folders, nameMap) {
  return folderDisplayNames(folders, nameMap)
    .map(name => `<span class="msg-folder-tag">${escHtml(name)}</span>`)
    .join('')
}

/** Neutral (non-red) tag marking a message that's gone from the server but kept in the archive. */
const DELETED_TAG = '<span class="msg-deleted-tag" title="Deleted on the mail server — kept in your archive">🗑 deleted on server</span>'

/** Add the deleted-on-server treatment to an already-rendered row (used after a server trash). */
export function markRowDeleted (row) {
  if (!row || row.classList.contains('is-deleted')) return
  row.classList.add('is-deleted')
  const tags = row.querySelector('.msg-tags')
  if (tags) tags.insertAdjacentHTML('beforeend', DELETED_TAG)
}

/**
 * Render a single message row with a selection checkbox.
 * @param {object} msg  Message record from the DB.
 * @param {object} [opts]
 * @param {string} [opts.ownerEmail]   This account's own address — flips From↔To on the meta line.
 * @param {object} [opts.folderNames]  { labelId: name } map for this account (from listFolders).
 * @param {boolean} [opts.showAccount] Whether to show the account/mailbox name (hide when single account).
 * @returns {string} HTML string to insert.
 */
export function renderMessageRow (msg, opts = {}) {
  // Show the RECEIVED date *with time* (not just the day) so a backup gap is visible at a
  // glance. received_at is when the email arrived — deliberately distinct from synced_at /
  // _date_modified (when we archived it), which can differ by months during a backfill.
  const date = msg.received_at
    ? new Date(Number(msg.received_at)).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : '—'

  // When the account owner is the sender, the From is just "us" — show who it went To instead.
  const ownerEmail   = (opts.ownerEmail || '').toLowerCase()
  const ownerIsSender = ownerEmail && String(msg.from_address || '').toLowerCase() === ownerEmail

  let correspondent
  if (ownerIsSender) {
    const to = fmtAddrList(msg.to_addresses)
    correspondent = `<span class="msg-dir">To:</span> ${to || '—'}`
  } else {
    const from = msg.from_name
      ? `${escHtml(msg.from_name)} &lt;${escHtml(msg.from_address || '')}&gt;`
      : escHtml(msg.from_address || '—')
    correspondent = `<span class="msg-dir">From:</span> ${from}`
  }

  const accountHtml = opts.showAccount === false
    ? ''
    : `<span class="msg-account">${escHtml(msg.account_id || '')}</span>`

  const attachmentIcon = msg.has_attachments ? '📎 ' : ''
  const starIcon       = msg.is_starred ? ' <span title="Starred" style="color:#f59e0b;">★</span>' : ''
  const deleted        = isTrue(msg.provider_deleted)
  const foldersHtml    = folderLabelsHtml(msg.folders, opts.folderNames)

  return `
    <div class="msg-row${deleted ? ' is-deleted' : ''}" data-id="${escHtml(msg._id)}" data-msgid="${escHtml(msg.message_id || '')}" data-account="${escHtml(msg.account_id || '')}">
      <div style="display:flex; align-items:flex-start; gap:10px;">
        <input type="checkbox" class="msg-select" data-id="${escHtml(msg._id)}"
               style="margin-top:3px; flex-shrink:0; cursor:pointer;">
        <div style="flex:1; min-width:0;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <div class="msg-subject" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
              ${attachmentIcon}${escHtml(msg.subject || '(no subject)')}${starIcon}
            </div>
            <div style="font-size:0.75rem; color:#9ca3af; white-space:nowrap; flex-shrink:0;">${date}</div>
          </div>
          <div class="msg-meta">
            <span class="msg-correspondent">${correspondent}</span>
            ${accountHtml}
          </div>
          <div class="msg-tags">${foldersHtml}${deleted ? DELETED_TAG : ''}</div>
        </div>
      </div>
    </div>`
}

/** Show/hide the action bar and update its label based on selection count. */
export function updateActionBar (actionBar, countEl, statusEl, count) {
  if (count > 0) {
    actionBar.style.display = 'flex'
    countEl.textContent = `${count} selected`
  } else {
    actionBar.style.display = 'none'
    countEl.textContent = ''
    statusEl.textContent = ''
  }
}

/** Sync the select-all checkbox tri-state (none / some / all). */
export function syncSelectAll (selectAllEl, total, selected) {
  if (selected === 0) {
    selectAllEl.checked = false
    selectAllEl.indeterminate = false
  } else if (selected === total) {
    selectAllEl.checked = true
    selectAllEl.indeterminate = false
  } else {
    selectAllEl.checked = false
    selectAllEl.indeterminate = true
  }
}