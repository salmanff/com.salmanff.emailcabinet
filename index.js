import { renderNav } from './nav.js'
import { runBackupForAccount } from './sync.js'
import { loadPrefs, listSyncStatus, setAccountEnabled, countMessages, countAttachments, reconcileAccountCounts } from './syncData.js'
import { initJobControl } from './jobControl.js'
import { evaluateOnboarding, renderOnboarding, renderGettingStarted } from './onboarding.js'

renderNav('index')

// ── DOM refs ─────────────────────────────────────────────────────────────────
const accountsList      = document.getElementById('accounts-list')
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

  // First-run gate: if the user isn't set up and has nothing archived, replace
  // the status cards with the intro + setup checklist and stop here.
  const ob = await evaluateOnboarding()
  if (ob.showIntro) {
    document.getElementById('normal-content').style.display = 'none'
    renderOnboarding(document.getElementById('onboarding-view'), ob)
    return
  }

  // Set up but archive still empty → show the normal page with a guidance banner.
  if (!ob.hasArchive) {
    renderGettingStarted(document.getElementById('getting-started'), ob)
  }

  renderBatchNote()

  // Let the background-backup control (run-now) refresh the accounts + stats after a cycle.
  window.refreshStatusPage = () => Promise.all([loadAccounts(), loadArchiveStats()])
  await Promise.all([loadAccounts(), loadArchiveStats(), initJobControl()])
}

// Clarify under "Run Backup Now" how much is fetched per run and where to change it.
function renderBatchNote () {
  const note = document.getElementById('batch-note')
  if (!note) return
  const batchSize = Number(prefs.batch_size) || 50
  const prefsHref = `/apps/${freezrMeta.appName}/prefs`
  note.innerHTML = `Each run backs up up to <strong>${batchSize}</strong> emails (oldest first) — ` +
    `run it again to fetch the next batch. You can change the batch size in ` +
    `<a href="${prefsHref}">Preferences</a>.`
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

    // Self-heal counter drift: recount each account that has a sync record against
    // the real collections, so "Messages archived" matches the Archive Overview.
    await Promise.all(accounts.map(async (acc) => {
      if (!syncMap[acc.connectionName]) return // never backed up → nothing to reconcile
      try {
        syncMap[acc.connectionName] = await reconcileAccountCounts(acc.connectionName, syncMap[acc.connectionName])
      } catch (e) { console.warn('Reconcile failed for', acc.connectionName, e) }
    }))

    // A re-auth error stays in the sync record until the next backup cycle clears it.
    // For accounts showing it, probe the connection: if the user has already
    // re-authorised, the card says so instead of asking again.
    await Promise.all(accounts.map(async (acc) => {
      const sync = syncMap[acc.connectionName]
      if (!sync || !isReauthError(sync.last_error)) return
      sync.reauth_resolved = await connectionIsAuthorized(acc.connectionName)
    }))

    accountsList.innerHTML = accounts.map(renderAccountCard).join('')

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

/**
 * One merged card per account: identity + backup toggle on top, and the full
 * per-account sync status (progress, counts, oldest/last-synced, errors) below.
 */
function renderAccountCard (acc) {
  const sync = syncMap[acc.connectionName] || {}
  let status = sync.complete ? 'complete' : (sync.status || 'idle')
  if (status === 'error' && sync.reauth_resolved) status = 'waiting'
  const statusBadge = `<span class="badge badge-${badgeClass(status)}">${status}</span>`
  const progressNote = sync.complete
    ? '<span class="badge badge-ok">Archive complete</span>'
    : (sync.page_token ? '<span class="badge badge-warn">More to archive</span>' : '')

  const fmt = (ms) => new Date(Number(ms)).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  const lastSynced = sync.last_synced_at ? fmt(sync.last_synced_at) : 'Never'
  const oldest = sync.oldest_archived_at ? fmt(sync.oldest_archived_at) : '—'
  const newest = sync.newest_archived_at ? fmt(sync.newest_archived_at) : '—'

  const metric = (label, value, muted, title) =>
    `<div class="sync-metric"${title ? ` title="${title}"` : ''}>${label}
       <span class="sync-metric-value${muted ? ' muted' : ''}">${value}</span>
     </div>`

  return `
    <div class="account-card" data-account="${acc.connectionName}">
      <div class="account-card-head">
        <div class="account-info">
          <div class="account-email">${acc.account_email || acc.connectionName}</div>
          <div class="account-meta">
            <span>${acc.provider || 'unknown'}</span>
            ${statusBadge}
            ${progressNote}
          </div>
        </div>
        <label class="account-toggle">
          <input type="checkbox" class="acc-toggle"
                 data-account="${acc.connectionName}"
                 ${sync.enabled ? 'checked' : ''}>
          Back up
        </label>
      </div>

      <div class="account-sync-grid">
        ${metric('Messages archived', sync.messages_archived || 0)}
        ${metric('Attachments', sync.attachments_archived || 0)}
        ${metric('Last synced', lastSynced, !sync.last_synced_at, 'When this account was last checked against the mail server (wall-clock time)')}
        ${metric('Newest email backed up', newest, !sync.newest_archived_at, 'Received date of the most recent email actually in your archive — if this lags behind “Last synced”, there is a gap')}
        ${metric(sync.complete ? 'Oldest backed up ✓' : 'Oldest so far', oldest, !sync.oldest_archived_at)}
      </div>

      ${renderLastError(sync)}
    </div>`
}

function isReauthError (text) {
  return /needs re-authorisation/i.test(text || '')
}

/** Deliberately not using handleTokenExpired here — a failed probe on page load
 *  must not auto-redirect the user to the re-auth flow. */
async function connectionIsAuthorized (connectionName) {
  try {
    await freezr.connections.mail.listFolders({ connectionName })
    return true
  } catch (err) {
    return false // still expired (or unreachable) — keep the original warning
  }
}

function renderLastError (sync) {
  if (!sync.last_error) return ''
  if (sync.reauth_resolved) {
    return `<div class="account-sync-warn">Last error: Mail connection needed re-authorisation —
      now re-authorised and waiting for the next sync cycle.</div>`
  }
  return `<div class="account-sync-error">Last error: ${renderErrorText(sync.last_error)}</div>`
}

// Escape error text (it can echo provider messages), then linkify the
// /account/resources mention so the user can click through to re-auth.
function renderErrorText (text) {
  const escaped = String(text).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ))
  return escaped.replace(/\/account\/resources/g, '<a href="/account/resources" target="_blank" rel="noopener">/account/resources</a>')
}

function badgeClass (status) {
  return { running: 'ok', complete: 'ok', idle: 'idle', paused: 'warn', waiting: 'warn', error: 'error' }[status] || 'idle'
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
  const deleteOnServerDelete = prefs.delete_on_server_delete === true || prefs.delete_on_server_delete === 'true'

  for (const accId of checked) {
    const account = accounts.find(a => a.connectionName === accId)
    if (!account) continue
    backupStatusTxt.textContent = `Backing up ${account.account_email || accId}…`
    try {
      const result = await runBackupForAccount(account, {
        batchSize,
        stripAttachments: strip,
        deleteOnServerDelete,
        folders: prefs.folders || '',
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