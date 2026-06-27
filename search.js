/**
 * search.js — Entry point for the search page. Wires all UI events.
 */
import { renderNav } from './nav.js'
import { buildQuery, queryMessages, deleteLocalCompletely, trashOnServer, markProviderDeleted, loadAccounts, loadFolders, isTokenExpired, PAGE_SIZE } from './searchData.js'
import { renderMessageRow, updateActionBar, syncSelectAll, markRowDeleted, folderDisplayNames } from './searchUi.js'
import { initMessageModal, openMessageModal, setFolderNameMaps } from './searchModal.js'

renderNav('search')
initMessageModal()

// ── DOM refs ──────────────────────────────────────────────────────────────────
const wordsInput    = document.getElementById('s-words')
const olderInput    = document.getElementById('s-older-than')
const newerInput    = document.getElementById('s-newer-than')
const largerInput   = document.getElementById('s-larger-than')
const onServerInput = document.getElementById('s-on-server')

const resultsList   = document.getElementById('results-list')
const loadMoreWrap  = document.getElementById('load-more-wrap')
const searchCount   = document.getElementById('search-count')
const selectAllWrap = document.getElementById('select-all-wrap')
const selectAllEl   = document.getElementById('select-all')

const actionBar     = document.getElementById('action-bar')
const actionCount   = document.getElementById('action-bar-count')
const actionStatus  = document.getElementById('action-status')

const btnSearch     = document.getElementById('btn-search')
const btnClear      = document.getElementById('btn-clear')
const btnLoadMore   = document.getElementById('btn-load-more')
const btnDeleteBoth  = document.getElementById('btn-delete-both')
const btnTrashServer = document.getElementById('btn-trash-server')

// ── State ─────────────────────────────────────────────────────────────────────
let currentSkip  = 0
let lastQuery    = {}
let totalShown   = 0  // how many rows are currently in the DOM
let allAccountIds = []  // full list of connection names
const accountEmailById    = {}  // connectionName → own address (lowercased), to flip From↔To
const folderNamesByAccount = {} // connectionName → { labelId: name }, for readable mailbox chips
const msgById    = new Map()  // _id → message record, for the detail modal

// Client-side "Filter results" state — which accounts / mailboxes are currently SHOWN.
// Keyed true = visible. Discovered from loaded results; reset on a fresh search.
let accountFilterState = {}  // accountId  → bool
let folderFilterState  = {}  // folderName → bool

// ── Init ──────────────────────────────────────────────────────────────────────
init()

async function init () {
  const accounts = await loadAccounts()
  allAccountIds = accounts.map(a => a.connectionName)
  accounts.forEach(a => { accountEmailById[a.connectionName] = (a.account_email || '').toLowerCase() })

  renderAccountFilters(accounts)
  const expired = await loadFolderMaps(accounts)
  setFolderNameMaps(folderNamesByAccount)
  renderAuthNotice(expired)
  runSearch(false)
}

/**
 * Fetch each account's folder/label names (in parallel) so rows show readable mailbox chips.
 * Returns the list of accounts whose connection has expired — never redirects, so archived
 * mail still loads. The expired accounts surface as a banner via renderAuthNotice().
 */
async function loadFolderMaps (accounts) {
  const expired = []
  const entries = await Promise.all(accounts.map(async a => {
    const res = await loadFolders(a.connectionName)
    if (res.expired) expired.push(a)
    return [a.connectionName, res.names]
  }))
  entries.forEach(([id, map]) => { folderNamesByAccount[id] = map })
  return expired
}

/** Show a non-blocking banner for accounts whose authorization has expired (no redirect). */
function renderAuthNotice (expiredAccounts) {
  const el = document.getElementById('auth-notice')
  if (!el) return
  if (!expiredAccounts || !expiredAccounts.length) {
    el.style.display = 'none'
    el.innerHTML = ''
    return
  }
  const names = expiredAccounts.map(a => escHtml(a.account_email || a.connectionName)).join(', ')
  el.innerHTML = `
    <div class="ec-auth-notice">
      <span>⚠️ Authorization for <strong>${names}</strong> has expired. Your archived mail is still shown below, but new mail from ${expiredAccounts.length > 1 ? 'these accounts' : 'this account'} won't be backed up until you reconnect.</span>
      <a class="btn btn-secondary btn-sm" href="/account/resources">Reconnect</a>
    </div>`
  el.style.display = 'block'
}

function renderAccountFilters (accounts) {
  const container = document.getElementById('account-filters')

  if (accounts.length === 0) {
    container.innerHTML = '<span style="font-size:0.82rem; color:#9ca3af;">No accounts found</span>'
    return
  }

  // Single account — no point showing a filter, just hide the row
  if (accounts.length === 1) {
    container.closest('.form-group').style.display = 'none'
    return
  }

  container.innerHTML = accounts.map(a => {
    const label = a.account_email || a.connectionName
    return `
      <label style="display:flex; align-items:center; gap:5px; font-size:0.85rem; color:#374151; cursor:pointer; white-space:nowrap; background:#f8fafc; border:1px solid #e2e6ef; border-radius:6px; padding:5px 10px;">
        <input type="checkbox" class="acc-filter" value="${escHtml(a.connectionName)}" checked>
        ${escHtml(label)}
      </label>`
  }).join('')

  // The mailbox chips sit ABOVE the collapsed Search section, so toggling one re-runs the
  // search immediately rather than waiting for the (now-hidden) Search button.
  container.querySelectorAll('.acc-filter').forEach(cb =>
    cb.addEventListener('change', () => runSearch(false)))
}

function getSelectedAccounts () {
  const boxes = [...document.querySelectorAll('.acc-filter')]
  if (!boxes.length) return null  // filter not rendered → no restriction
  return boxes.filter(b => b.checked).map(b => b.value)
}

// ── Helpers: read form values ─────────────────────────────────────────────────
function readFilters () {
  const words = wordsInput.value.trim().toLowerCase() || null

  const olderVal = olderInput.value   // YYYY-MM-DD or ''
  const newerVal = newerInput.value

  const olderThan = olderVal ? new Date(olderVal).getTime() : null
  const newerThan = newerVal ? new Date(newerVal).getTime() : null

  const mbStr = largerInput.value.trim()
  const largerThan = mbStr ? Math.round(parseFloat(mbStr) * 1024 * 1024) : null

  const accounts = getSelectedAccounts()
  const onServerOnly = !!(onServerInput && onServerInput.checked)

  return { words, olderThan, newerThan, largerThan, accounts, allAccounts: allAccountIds, onServerOnly }
}

// ── Run search ────────────────────────────────────────────────────────────────
async function runSearch (append = false) {
  if (!append) {
    currentSkip  = 0
    totalShown   = 0
    msgById.clear()
    accountFilterState = {}   // a fresh query → rebuild the result-filter chips from scratch
    folderFilterState  = {}
    resultsList.innerHTML = '<div class="freezr-spinner-overlay"><div class="freezr-spinner"></div></div>'
    loadMoreWrap.style.display  = 'none'
    searchCount.textContent     = ''
    selectAllWrap.style.display = 'none'
    document.getElementById('result-filters').style.display = 'none'
    updateActionBar(actionBar, actionCount, actionStatus, 0)
  }

  lastQuery = buildQuery(readFilters())

  try {
    const results = await queryMessages(lastQuery, currentSkip)

    if (!append) {
      resultsList.innerHTML = results.length === 0
        ? '<div class="ec-empty">No messages found.</div>'
        : ''
    }

    results.forEach(msg => {
      resultsList.insertAdjacentHTML('beforeend', renderMessageRow(msg, {
        ownerEmail: accountEmailById[msg.account_id],
        folderNames: folderNamesByAccount[msg.account_id],
        showAccount: allAccountIds.length > 1
      }))
      msgById.set(msg._id, msg)
      totalShown++
    })

    // Wire checkbox events for newly added rows
    resultsList.querySelectorAll('.msg-select').forEach(cb => {
      if (!cb.dataset.wired) {
        cb.dataset.wired = '1'
        cb.addEventListener('change', onCheckboxChange)
      }
    })

    if (totalShown > 0) selectAllWrap.style.display = 'flex'

    // Discover accounts/mailboxes present, (re)build the Filter-results chips, then apply
    // the current filter — applyResultFilter() also writes the result counts.
    discoverFilters()
    renderResultFilters()
    applyResultFilter()

    loadMoreWrap.style.display = results.length === PAGE_SIZE ? 'block' : 'none'
    currentSkip += results.length
  } catch (err) {
    resultsList.innerHTML = `<div class="ec-error">Search error: ${escHtml(err.message)}</div>`
    console.error('Search error', err)
  }
}

// ── Filter results (client-side narrowing of the loaded set) ────────────────────
/** Note every account / mailbox seen in the loaded results; default new ones to shown. */
function discoverFilters () {
  for (const msg of msgById.values()) {
    const acc = msg.account_id || ''
    if (!(acc in accountFilterState)) accountFilterState[acc] = true
    folderDisplayNames(msg.folders, folderNamesByAccount[acc]).forEach(name => {
      if (!(name in folderFilterState)) folderFilterState[name] = true
    })
  }
}

function filterChip (cls, value, label, checked) {
  return `<label class="filter-chip">
    <input type="checkbox" class="${cls}" value="${escHtml(value)}" ${checked ? 'checked' : ''}>
    ${escHtml(label)}
  </label>`
}

/** Build the Filter-results panel from the discovered state, preserving checked states. */
function renderResultFilters () {
  const panel   = document.getElementById('result-filters')
  const accBox  = document.getElementById('filter-accounts')
  const folBox  = document.getElementById('filter-folders')
  const accGrp  = document.getElementById('filter-accounts-group')
  const folGrp  = document.getElementById('filter-folders-group')

  const accIds   = Object.keys(accountFilterState).sort()
  const folNames = Object.keys(folderFilterState).sort((a, b) => a.localeCompare(b))

  // Nothing worth filtering (no results, or a single account with no mailbox info) → hide.
  if (totalShown === 0 || (accIds.length <= 1 && folNames.length === 0)) {
    panel.style.display = 'none'
    return
  }
  panel.style.display = 'block'

  // Accounts chips only make sense with more than one account.
  if (accIds.length > 1) {
    accGrp.style.display = ''
    accBox.innerHTML = accIds.map(id =>
      filterChip('rf-acc', id, accountEmailById[id] || id, accountFilterState[id] !== false)).join('')
  } else {
    accGrp.style.display = 'none'
  }

  if (folNames.length > 0) {
    folGrp.style.display = ''
    folBox.innerHTML = folNames.map(n =>
      filterChip('rf-fol', n, n, folderFilterState[n] !== false)).join('')
  } else {
    folGrp.style.display = 'none'
  }

  panel.querySelectorAll('.rf-acc').forEach(cb =>
    cb.addEventListener('change', () => { accountFilterState[cb.value] = cb.checked; applyResultFilter() }))
  panel.querySelectorAll('.rf-fol').forEach(cb =>
    cb.addEventListener('change', () => { folderFilterState[cb.value] = cb.checked; applyResultFilter() }))
}

/** True when a message passes the current account + mailbox filter. */
function isMsgVisible (msg) {
  if (!msg) return true
  if (accountFilterState[msg.account_id || ''] === false) return false
  const names = folderDisplayNames(msg.folders, folderNamesByAccount[msg.account_id])
  if (names.length === 0) return true            // no mailbox info → can't filter it out
  return names.some(n => folderFilterState[n] !== false)
}

/**
 * Show/hide rows per the filter, UNCHECKING any row it hides so a hidden message can never
 * be caught by Select-all or a bulk action. Also refreshes the result count and action bar.
 */
function applyResultFilter () {
  let visible = 0
  resultsList.querySelectorAll('.msg-row').forEach(row => {
    const show = isMsgVisible(msgById.get(row.dataset.id))
    row.style.display = show ? '' : 'none'
    if (show) {
      visible++
    } else {
      const cb = row.querySelector('.msg-select')
      if (cb) cb.checked = false
    }
  })
  updateResultCount(visible)
  refreshActionState()
}

/** "Showing 45 of 50 loaded (5 filtered out)" — makes a fully-filtered Load-more obvious. */
function updateResultCount (visible) {
  if (totalShown === 0) { searchCount.textContent = '0 results'; return }
  const hidden = totalShown - visible
  searchCount.textContent = hidden > 0
    ? `Showing ${visible} of ${totalShown} loaded (${hidden} filtered out)`
    : `Showing ${totalShown} result(s)`
}

// ── Selection helpers ─────────────────────────────────────────────────────────
function escHtml (str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** A checkbox counts only if its row is visible (not filtered out). */
function rowIsVisible (cb) {
  const row = cb.closest('.msg-row')
  return !!row && row.style.display !== 'none'
}

function getCheckedBoxes () {
  return [...resultsList.querySelectorAll('.msg-select:checked')].filter(rowIsVisible)
}

function getAllBoxes () {
  return [...resultsList.querySelectorAll('.msg-select')].filter(rowIsVisible)
}

function refreshActionState () {
  const checked = getCheckedBoxes()
  updateActionBar(actionBar, actionCount, actionStatus, checked.length)
  syncSelectAll(selectAllEl, getAllBoxes().length, checked.length)
}

function onCheckboxChange () {
  refreshActionState()
}

// ── Open detail modal on row click (ignoring the selection checkbox) ────────────
resultsList.addEventListener('click', (e) => {
  if (e.target.closest('.msg-select')) return  // checkbox manages its own state
  const row = e.target.closest('.msg-row')
  if (!row) return
  const msg = msgById.get(row.dataset.id)
  if (msg) openMessageModal(msg)
})

// ── Select-all toggle ─────────────────────────────────────────────────────────
selectAllEl.addEventListener('change', () => {
  const state = selectAllEl.checked
  getAllBoxes().forEach(cb => { cb.checked = state })
  refreshActionState()
})

// ── Bulk actions ──────────────────────────────────────────────────────────────
// "Delete everywhere" — trash on the mail server AND remove the local archive copy
// (record + EML + attachment files). The server delete runs first: if it fails (e.g. a
// read-only connection or expired token) we keep the local copy and report the error,
// rather than losing the archive while the message still lives on the server.
btnDeleteBoth.addEventListener('click', async () => {
  const boxes = getCheckedBoxes()
  if (!boxes.length) return
  if (!confirm(`Delete ${boxes.length} message(s) from BOTH the mail server and your archive? This cannot be undone.`)) return

  setActionBusy(true, 'Deleting…')
  let done = 0, failed = 0, authExpired = false

  for (const cb of boxes) {
    const row   = cb.closest('.msg-row')
    const accId = row?.dataset.account || ''
    const msgId = row?.dataset.msgid   || ''
    if (!accId || !msgId) { failed++; continue }
    try {
      await trashOnServer(accId, msgId)
      await deleteLocalCompletely(accId, msgId)
      if (row) { row.remove(); totalShown-- }
      msgById.delete(cb.dataset.id)
      done++
    } catch (err) {
      // A single expired/read-only connection shouldn't navigate away mid-action and lose
      // the selection — note it and keep going (other accounts may succeed).
      if (isTokenExpired(err)) { authExpired = true; failed++; continue }
      console.warn('Delete everywhere failed', msgId, err)
      failed++
    }
  }

  const note = authExpired ? ' — reconnect expired accounts at /account/resources' : ''
  setActionBusy(false, failed ? `Done — ${failed} error(s)${note}` : `Deleted ${done} everywhere`)
  applyResultFilter()  // recompute visible/filtered counts + action bar after removals
  if (totalShown === 0) selectAllWrap.style.display = 'none'
})

btnTrashServer.addEventListener('click', async () => {
  const boxes = getCheckedBoxes()
  if (!boxes.length) return
  if (!confirm(`Trash ${boxes.length} message(s) on the mail server?`)) return

  setActionBusy(true, 'Trashing on server…')
  let done = 0, failed = 0, authExpired = false

  for (const cb of boxes) {
    const row    = cb.closest('.msg-row')
    const accId  = row?.dataset.account || ''
    const msgId  = row?.dataset.msgid   || ''
    if (!accId || !msgId) { failed++; continue }
    try {
      await trashOnServer(accId, msgId)
      done++
      // Persist provider_deleted so the distinction survives a refresh, and reflect it now.
      try { await markProviderDeleted(cb.dataset.id) } catch (e) { console.warn('Could not flag local record deleted', e) }
      markRowDeleted(row)
    } catch (err) {
      // Don't redirect — a single expired connection shouldn't navigate away mid-action and
      // lose the user's selection. Note it and keep going (other accounts may be fine).
      if (isTokenExpired(err)) { authExpired = true; failed++; continue }
      console.warn('Trash failed', msgId, err)
      failed++
    }
  }

  const note = authExpired ? ' — reconnect expired accounts at /account/resources' : ''
  setActionBusy(false, failed ? `Done — ${failed} error(s)${note}` : `Trashed ${done} on server`)
})

function setActionBusy (busy, msg) {
  btnDeleteBoth.disabled   = busy
  btnTrashServer.disabled  = busy
  actionStatus.textContent = msg || ''
}

// ── Event wiring ──────────────────────────────────────────────────────────────
btnSearch.addEventListener('click',   () => runSearch(false))
btnLoadMore.addEventListener('click', () => runSearch(true))
wordsInput.addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(false) })
btnClear.addEventListener('click', () => {
  wordsInput.value = ''
  olderInput.value = ''
  newerInput.value = ''
  largerInput.value = ''
  if (onServerInput) onServerInput.checked = false
  runSearch(false)
})