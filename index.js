import { renderNav } from './nav.js'
import { runBackupForAccount } from './sync.js'
import { loadPrefs, listSyncStatus, setAccountEnabled, countMessages, countAttachments } from './syncData.js'
import { initJobControl } from './jobControl.js'

renderNav('index')

// ── DOM refs ─────────────────────────────────────────────────────────────────
const accountsList      = document.getElementById('accounts-list')
const syncStatusList    = document.getElementById('sync-status-list')
const btnRunBackup      = document.getElementById('btn-run-backup')
const backupStatusTxt   = document.getElementById('backup-status-text')
const permNotice        = document.getElementById('perm-notice')
const backupProgressWrap = document.getElementById('backup-progress-wrap')
const backupProgressBar  = document.getElementById('backup-progress-bar')

const statMessages    = document.getElementById('stat-messages')
const statAttachments = document.getElementById('stat-attachments')
const statAccounts    = document.getElementById('stat-accounts')

// ── State ────────────────────────────────────────────────────────────────────
let accounts = []
let syncMap  = {}
let prefs    = {}

// ── Init ──────────────────────────────────────────────────────────────────────
init()

async function init () {
  prefs = await loadPrefs()
  // Let the background-backup control (run-now) refresh the accounts + stats after a cycle.
  window.refreshStatusPage = () => Promise.all([loadAccounts(), loadArchiveStats()])
  await Promise.all([loadAccounts(), loadArchiveStats(), initJobControl()])
}

// ── Load connected mail accounts ──────────────────────────────────────────────
async function loadAccounts () {
  try {
    const res = await freezr.connections.mail.listAccounts()
    accounts = res.accounts || []

    if (accounts.length === 0) {
      accountsList.innerHTML = `
        <div class="ec-empty">
          No mail connections found.<br>
          Add a Gmail or Exchange connection in
          <a href="/account/resources">Account Resources</a>.
        </div>`
      return
    }

    const syncRecords = await listSyncStatus()
    syncMap = {}
    syncRecords.forEach(s => { syncMap[s.account_id] = s })

    accountsList.innerHTML = accounts.map(renderAccountRow).join('')
    syncStatusList.innerHTML = accounts.map(renderSyncStatus).join('')

    statAccounts.textContent = accounts.length
    updateBackupButton()

    accountsList.querySelectorAll('.acc-toggle').forEach(cb => {
      cb.addEventListener('change', async () => {
        updateBackupButton()
        try { await setAccountEnabled(cb.dataset.account, cb.checked) } catch (e) { console.warn(e) }
      })
    })
  } catch (err) {
    if (freezr.connections.mail.handleTokenExpired(err)) return
    if (err.status === 403 || err.status === 401) permNotice.style.display = 'block'
    accountsList.innerHTML = `<div class="ec-error">Could not load accounts: ${err.message}</div>`
  }
}

function renderAccountRow (acc) {
  const sync = syncMap[acc.connectionName] || {}
  const lastSync = sync.last_synced_at
    ? `Last synced: ${new Date(sync.last_synced_at).toLocaleString()}`
    : 'Never synced'
  const status = sync.complete ? 'complete' : (sync.status || 'idle')
  const statusBadge = `<span class="badge badge-${badgeClass(status)}">${status}</span>`

  return `
    <div class="account-row" data-account="${acc.connectionName}">
      <div class="account-info">
        <div class="account-email">${acc.account_email || acc.connectionName}</div>
        <div class="account-meta">${acc.provider || 'unknown'} · ${lastSync} ${statusBadge}</div>
      </div>
      <label class="account-toggle">
        <input type="checkbox" class="acc-toggle"
               data-account="${acc.connectionName}"
               ${sync.enabled ? 'checked' : ''}>
        Back up
      </label>
    </div>`
}

function renderSyncStatus (acc) {
  const sync = syncMap[acc.connectionName] || {}
  const progressNote = sync.complete
    ? '<span class="badge badge-ok">Archive complete</span>'
    : (sync.page_token ? '<span class="badge badge-warn">More to archive</span>' : '')

  const lastSynced = sync.last_synced_at
    ? `Last synced: <strong>${new Date(sync.last_synced_at).toLocaleString()}</strong>`
    : 'Never synced'

  const fmtFull = (ms) => new Date(Number(ms)).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
  const oldestNote = sync.oldest_archived_at
    ? (sync.complete
        ? `Oldest backed up: <strong>${fmtFull(sync.oldest_archived_at)}</strong> <span style="color:#065f46;">✓ all backed up</span>`
        : `Oldest backed up so far: <strong>${fmtFull(sync.oldest_archived_at)}</strong>`)
    : ''

  return `
    <div style="padding:10px 0; border-bottom:1px solid #f3f4f6;">
      <strong style="font-size:0.88rem;">${acc.account_email || acc.connectionName}</strong> ${progressNote}
      <div style="font-size:0.78rem;color:#6b7280;margin-top:4px;">
        ${lastSynced}
        ${oldestNote ? ` · ${oldestNote}` : ''}
      </div>
      <div style="font-size:0.78rem;color:#6b7280;margin-top:2px;">
        Messages archived: <strong>${sync.messages_archived || 0}</strong> ·
        Attachments: <strong>${sync.attachments_archived || 0}</strong>
        ${sync.last_error ? `<br><span style="color:#991b1b;">Last error: ${sync.last_error}</span>` : ''}
      </div>
    </div>`
}

function badgeClass (status) {
  return { running: 'ok', complete: 'ok', idle: 'idle', paused: 'warn', error: 'error' }[status] || 'idle'
}

function updateBackupButton () {
  const anyChecked = [...document.querySelectorAll('.acc-toggle')].some(c => c.checked)
  btnRunBackup.disabled = !anyChecked
  if (!anyChecked) backupStatusTxt.textContent = 'Select at least one account to back up.'
  else if (!backupStatusTxt.textContent.startsWith('Backing')) backupStatusTxt.textContent = ''
}

// ── Archive stats ─────────────────────────────────────────────────────────────
async function loadArchiveStats () {
  try {
    const [msgs, atts] = await Promise.all([countMessages(), countAttachments()])
    statMessages.textContent    = msgs
    statAttachments.textContent = atts
  } catch (err) {
    console.warn('Stats load failed', err)
  }
}

// ── Run backup ────────────────────────────────────────────────────────────────
btnRunBackup.addEventListener('click', runBackup)

async function runBackup () {
  const checked = [...accountsList.querySelectorAll('.acc-toggle:checked')].map(c => c.dataset.account)
  if (!checked.length) return

  btnRunBackup.disabled = true
  backupProgressWrap.style.display = 'block'
  backupProgressBar.style.width = '0%'

  const batchSize = Number(prefs.batch_size) || 50
  const strip = prefs.strip_attachments !== false

  for (const accId of checked) {
    const account = accounts.find(a => a.connectionName === accId)
    if (!account) continue
    backupStatusTxt.textContent = `Backing up ${account.account_email || accId}…`
    try {
      const result = await runBackupForAccount(account, {
        batchSize,
        stripAttachments: strip,
        onProgress: ({ total, done }) => {
          const pct = total ? Math.round((done / total) * 100) : 0
          backupProgressBar.style.width = pct + '%'
        }
      })
      if (result && result.aborted) return // token expired → already redirected
      if (result) {
        backupStatusTxt.textContent = result.complete
          ? `${account.account_email || accId}: archive complete ✓`
          : `${account.account_email || accId}: archived ${result.archived} this batch — run again for more`
      }
    } catch (err) {
      backupStatusTxt.textContent = `Error on ${account.account_email || accId}: ${err.message}`
    }
  }

  backupProgressBar.style.width = '100%'
  await Promise.all([loadAccounts(), loadArchiveStats()])
  btnRunBackup.disabled = false
  setTimeout(() => {
    backupProgressWrap.style.display = 'none'
    backupProgressBar.style.width = '0%'
  }, 1500)
}