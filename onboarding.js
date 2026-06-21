/**
 * onboarding.js — First-run experience for Email Cabinet.
 *
 * Evaluates whether the user is ready to use the app (mail permission granted,
 * at least one mailbox connected, and something archived). When the essentials
 * aren't yet in place AND nothing has been archived, the status page swaps its
 * normal cards for an intro + a setup checklist that deep-links to the exact
 * freezr pages where each step is completed. When the user IS set up but the
 * archive is still empty, it instead returns the short "getting started"
 * guidance shown as a banner above the normal status page.
 */
import { hasArchivedMessages } from './syncData.js'

const APP_SETTINGS_URL = '/account/app/settings/' + freezrMeta.appName
const CONNECTIONS_URL  = '/account/resources'
const SEARCH_URL       = '/apps/' + freezrMeta.appName + '/search'

/**
 * Plain-English description of the app. Shared between the intro card and the
 * README so the two never drift apart.
 */
export const APP_INTRO_HTML = `
  <p><strong>Email Cabinet</strong> backs up your email into your own personal
  freezr storage. Every message is saved as a standard <code>.eml</code> file
  (with its attachments stored alongside), then indexed so you can search your
  whole history by word, sender, date or size — and safely prune your live
  mailbox once a message is archived.</p>
  <p>Because it runs on <strong>freezr</strong> — a personal-server platform
  where apps are front-end only and your data stays in your own storage — nothing
  leaves your server. Your mail credentials are held and refreshed by freezr (the
  app never sees them), the archive lives in your storage, and backups run as a
  background job on your own compute. No third party holds your email.</p>`

/**
 * Inspect permissions, connected mailboxes and the archive.
 * Returns the flags the status page needs to decide what to show.
 */
export async function evaluateOnboarding () {
  // ── Permissions ──────────────────────────────────────────────────────────
  let perms = []
  try {
    perms = await freezr.perms.getAppPermissions()
  } catch (e) {
    console.warn('getAppPermissions failed', e)
  }
  const granted = (name) => {
    const p = (perms || []).find(x => x.name === name)
    return !!(p && p.granted)
  }
  const mailPerm     = granted('mail_read')
  const runPerm      = granted('run_backup')
  const schedulePerm = granted('schedule_backup')

  // ── Connected mailboxes (needs mail perm; can throw without it) ───────────
  let accounts = []
  let accountsError = null
  try {
    if (freezr.connections && freezr.connections.mail) {
      const res = await freezr.connections.mail.listAccounts()
      accounts = (res && res.accounts) || []
    }
  } catch (e) {
    accountsError = e
  }
  const hasAccounts = accounts.length > 0

  // ── Archive ───────────────────────────────────────────────────────────────
  let hasArchive = false
  try {
    hasArchive = await hasArchivedMessages()
  } catch (e) {
    console.warn('hasArchivedMessages failed', e)
  }

  // Show the intro/setup screen only when nothing is archived yet AND an
  // essential is missing (mail permission or a connected mailbox).
  const showIntro = !hasArchive && (!mailPerm || !hasAccounts)

  return { mailPerm, runPerm, schedulePerm, accounts, hasAccounts, accountsError, hasArchive, showIntro }
}

// ── Intro + setup checklist ──────────────────────────────────────────────────

function buildSteps (state) {
  const jobPermsDone = state.runPerm && state.schedulePerm
  return [
    {
      done: state.mailPerm,
      title: 'Grant mail access',
      body: state.mailPerm
        ? 'Email Cabinet can read your connected mailboxes.'
        : 'Email Cabinet needs permission to read your mail before it can archive anything.',
      action: state.mailPerm ? null : { href: APP_SETTINGS_URL, label: 'Open App Settings' }
    },
    {
      done: state.hasAccounts,
      title: 'Connect a mailbox',
      body: state.hasAccounts
        ? state.accounts.length + ' mailbox' + (state.accounts.length === 1 ? '' : 'es') + ' connected.'
        : (state.mailPerm
            ? 'Add a Gmail (or other) account so there is something to back up.'
            : 'Once mail access is granted, connect a Gmail (or other) account to back up.'),
      action: state.hasAccounts ? null : { href: CONNECTIONS_URL, label: 'Connect a mailbox' }
    },
    {
      done: jobPermsDone,
      optional: true,
      title: 'Enable background backups (optional)',
      body: jobPermsDone
        ? 'Background backup is permitted — you can switch it on from the status page.'
        : 'Grant the run / schedule permissions if you want Email Cabinet to keep archiving automatically in the background. You can always back up manually instead.',
      action: jobPermsDone ? null : { href: APP_SETTINGS_URL, label: 'Open App Settings' }
    },
    {
      done: state.hasArchive,
      title: 'Run your first backup',
      body: 'Once the steps above are done, return here to pick your accounts and archive your mail in batches — or let the background job do it for you.',
      action: null
    }
  ]
}

function escAttr (str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

function renderStep (step, i) {
  const marker = step.done
    ? '<span class="ec-step-mark ec-step-done">✓</span>'
    : '<span class="ec-step-mark">' + (i + 1) + '</span>'
  const action = step.action
    ? '<a class="btn btn-primary btn-sm ec-step-action" href="' + escAttr(step.action.href) + '">' + step.action.label + '</a>'
    : ''
  const optional = step.optional ? ' <span class="badge badge-idle">optional</span>' : ''
  return `
    <li class="ec-step${step.done ? ' is-done' : ''}">
      ${marker}
      <div class="ec-step-body">
        <div class="ec-step-title">${step.title}${optional}</div>
        <div class="ec-step-text">${step.body}</div>
      </div>
      ${action}
    </li>`
}

/** Render the full intro + checklist into `container`. */
export function renderOnboarding (container, state) {
  if (!container) return
  const steps = buildSteps(state)
  container.innerHTML = `
    <div class="ec-card ec-intro">
      <h2>Welcome to Email Cabinet</h2>
      ${APP_INTRO_HTML}
    </div>
    <div class="ec-card">
      <h2>Get set up</h2>
      <p class="ec-intro-lead">A couple of quick steps and you'll be archiving mail:</p>
      <ol class="ec-checklist">
        ${steps.map(renderStep).join('')}
      </ol>
    </div>`
  container.style.display = 'block'
}

/**
 * Short guidance shown above the normal status page when the user is set up
 * (mail permission + a mailbox) but the archive is still empty.
 */
export function renderGettingStarted (container, state) {
  if (!container) return
  const needJobPerm = !state.runPerm || !state.schedulePerm
  const jobNote = needJobPerm
    ? ' Background backup needs the run/schedule permissions — grant them in <a href="' + APP_SETTINGS_URL + '">App Settings</a>.'
    : ''
  container.innerHTML = `
    <strong>You're set up — let's fill your cabinet.</strong>
    Nothing is archived yet. Pick the account(s) you want to back up below, then
    either press <em>Run Backup Now</em> to archive a batch at a time, or switch on
    <em>Automatic background backup</em> to archive on a schedule.${jobNote}
    Once messages are in, head to <a href="${SEARCH_URL}">Search</a> to find anything instantly.`
  container.style.display = 'block'
}
