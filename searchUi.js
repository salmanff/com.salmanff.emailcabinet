/**
 * searchUi.js — DOM rendering helpers for the search page.
 */

function escHtml (str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Render a single message row with a selection checkbox.
 * @param {object} msg  Message record from the DB.
 * @returns {string} HTML string to insert.
 */
export function renderMessageRow (msg) {
  const date = msg.received_at
    ? new Date(Number(msg.received_at)).toLocaleDateString()
    : '—'

  const from = msg.from_name
    ? `${escHtml(msg.from_name)} &lt;${escHtml(msg.from_address || '')}&gt;`
    : escHtml(msg.from_address || '—')

  const attachmentIcon = msg.has_attachments ? '📎 ' : ''
  const deletedIcon    = msg.provider_deleted ? ' <span title="Deleted on mail server" style="color:#9ca3af;">🗑</span>' : ''
  const starIcon       = msg.is_starred ? ' <span title="Starred" style="color:#f59e0b;">★</span>' : ''

  return `
    <div class="msg-row" data-id="${escHtml(msg._id)}" data-msgid="${escHtml(msg.message_id || '')}" data-account="${escHtml(msg.account_id || '')}">
      <div style="display:flex; align-items:flex-start; gap:10px;">
        <input type="checkbox" class="msg-select" data-id="${escHtml(msg._id)}"
               style="margin-top:3px; flex-shrink:0; cursor:pointer;">
        <div style="flex:1; min-width:0;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <div class="msg-subject" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
              ${attachmentIcon}${escHtml(msg.subject || '(no subject)')}${starIcon}${deletedIcon}
            </div>
            <div style="font-size:0.75rem; color:#9ca3af; white-space:nowrap; flex-shrink:0;">${date}</div>
          </div>
          <div class="msg-meta">${from} · ${escHtml(msg.account_id || '')}</div>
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