/**
 * search.js — Entry point for the search page. Wires all UI events.
 */
import { renderNav } from './nav.js'
import { buildQuery, queryMessages, deleteLocalMessage, trashOnServer, loadAccounts, PAGE_SIZE } from './searchData.js'
import { renderMessageRow, updateActionBar, syncSelectAll } from './searchUi.js'

renderNav('search')

// ── DOM refs ──────────────────────────────────────────────────────────────────
const wordsInput    = document.getElementById('s-words')
const olderInput    = document.getElementById('s-older-than')
const newerInput    = document.getElementById('s-newer-than')
const largerInput   = document.getElementById('s-larger-than')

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
const btnDeleteLocal = document.getElementById('btn-delete-local')
const btnTrashServer = document.getElementById('btn-trash-server')

// ── State ─────────────────────────────────────────────────────────────────────
let currentSkip  = 0
let lastQuery    = {}
let totalShown   = 0  // how many rows are currently in the DOM
let allAccountIds = []  // full list of connection names

// ── Init ──────────────────────────────────────────────────────────────────────
init()

async function init () {
  await loadAccountFilters()
  runSearch(false)
}

async function loadAccountFilters () {
  const container = document.getElementById('account-filters')
  const accounts = await loadAccounts()
  allAccountIds = accounts.map(a => a.connectionName)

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

  return { words, olderThan, newerThan, largerThan, accounts, allAccounts: allAccountIds }
}

// ── Run search ────────────────────────────────────────────────────────────────
async function runSearch (append = false) {
  if (!append) {
    currentSkip  = 0
    totalShown   = 0
    resultsList.innerHTML = '<div class="freezr-spinner-overlay"><div class="freezr-spinner"></div></div>'
    loadMoreWrap.style.display  = 'none'
    searchCount.textContent     = ''
    selectAllWrap.style.display = 'none'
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
      resultsList.insertAdjacentHTML('beforeend', renderMessageRow(msg))
      totalShown++
    })

    // Wire checkbox events for newly added rows
    resultsList.querySelectorAll('.msg-select').forEach(cb => {
      if (!cb.dataset.wired) {
        cb.dataset.wired = '1'
        cb.addEventListener('change', onCheckboxChange)
      }
    })

    searchCount.textContent = totalShown === 0
      ? '0 results'
      : `Showing ${totalShown} result(s)`

    if (totalShown > 0) selectAllWrap.style.display = 'flex'

    loadMoreWrap.style.display = results.length === PAGE_SIZE ? 'block' : 'none'
    currentSkip += results.length
  } catch (err) {
    resultsList.innerHTML = `<div class="ec-error">Search error: ${escHtml(err.message)}</div>`
    console.error('Search error', err)
  }
}

// ── Selection helpers ─────────────────────────────────────────────────────────
function escHtml (str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function getCheckedBoxes () {
  return [...resultsList.querySelectorAll('.msg-select:checked')]
}

function getAllBoxes () {
  return [...resultsList.querySelectorAll('.msg-select')]
}

function refreshActionState () {
  const checked = getCheckedBoxes()
  updateActionBar(actionBar, actionCount, actionStatus, checked.length)
  syncSelectAll(selectAllEl, getAllBoxes().length, checked.length)
}

function onCheckboxChange () {
  refreshActionState()
}

// ── Select-all toggle ─────────────────────────────────────────────────────────
selectAllEl.addEventListener('change', () => {
  const state = selectAllEl.checked
  getAllBoxes().forEach(cb => { cb.checked = state })
  refreshActionState()
})

// ── Bulk actions ──────────────────────────────────────────────────────────────
btnDeleteLocal.addEventListener('click', async () => {
  const boxes = getCheckedBoxes()
  if (!boxes.length) return
  if (!confirm(`Delete ${boxes.length} message(s) from your local archive? This cannot be undone.`)) return

  setActionBusy(true, 'Deleting…')
  let done = 0, failed = 0

  for (const cb of boxes) {
    try {
      await deleteLocalMessage(cb.dataset.id)
      const row = cb.closest('.msg-row')
      if (row) { row.remove(); totalShown-- }
      done++
    } catch (err) {
      console.warn('Delete failed', cb.dataset.id, err)
      failed++
    }
  }

  searchCount.textContent = `Showing ${totalShown} result(s)`
  setActionBusy(false, failed ? `Done — ${failed} error(s)` : `Deleted ${done}`)
  refreshActionState()
  if (totalShown === 0) selectAllWrap.style.display = 'none'
})

btnTrashServer.addEventListener('click', async () => {
  const boxes = getCheckedBoxes()
  if (!boxes.length) return
  if (!confirm(`Trash ${boxes.length} message(s) on the mail server?`)) return

  setActionBusy(true, 'Trashing on server…')
  let done = 0, failed = 0

  for (const cb of boxes) {
    const row    = cb.closest('.msg-row')
    const accId  = row?.dataset.account || ''
    const msgId  = row?.dataset.msgid   || ''
    if (!accId || !msgId) { failed++; continue }
    try {
      await trashOnServer(accId, msgId)
      done++
      // Update local record to reflect provider_deleted so icon shows on refresh
      if (row) {
        const del = row.querySelector('.msg-subject')
        if (del && !del.innerHTML.includes('🗑')) {
          del.insertAdjacentHTML('beforeend', ' <span title="Deleted on mail server" style="color:#9ca3af;">🗑</span>')
        }
      }
    } catch (err) {
      if (freezr.connections.mail.handleTokenExpired(err)) return
      console.warn('Trash failed', msgId, err)
      failed++
    }
  }

  setActionBusy(false, failed ? `Done — ${failed} error(s)` : `Trashed ${done} on server`)
})

function setActionBusy (busy, msg) {
  btnDeleteLocal.disabled  = busy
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
  runSearch(false)
})