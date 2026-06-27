/**
 * jobControl.js — Status-page control for the background backup job.
 * Provides the master ON/OFF switch (crucial for testing), a "run once now" button,
 * and a live status line. Talks to freezr.jobs.{ping,run,schedule,unschedule} and
 * stores the on/off flag in the prefs record so the JOB ITSELF honours it server-side.
 */

const PREFS_ID = 'user_prefs'
const JOB_NAME = 'backup'

let els = {}

export async function initJobControl () {
  els = {
    statusLine: document.getElementById('job-status-line'),
    toggle:     document.getElementById('job-auto-toggle'),
    toggleHint: document.getElementById('job-toggle-hint'),
    runBtn:     document.getElementById('job-run-now'),
    runStatus:  document.getElementById('job-run-status')
  }
  if (!els.toggle) return // card not on this page

  els.toggle.addEventListener('change', onToggle)
  els.runBtn.addEventListener('click', onRunNow)

  await refresh()
}

/** Read prefs + job state and paint the card. */
async function refresh () {
  const [prefs, ping] = await Promise.all([readPrefs(), pingJob()])

  const enabled = prefs.auto_backup_enabled === true || prefs.auto_backup_enabled === 'true'
  els.toggle.checked = enabled

  const j = (ping && ping.jobs && ping.jobs[JOB_NAME]) || {}
  const granted = j.schedule_job_granted
  const runnable = j.run_job_granted
  const canRunHere = j.trusted || (ping && ping.has_compute)

  // The toggle only makes sense if scheduling is granted AND the job can run somewhere.
  els.toggle.disabled = !granted || !canRunHere
  els.runBtn.disabled = !runnable || !canRunHere

  const bits = []
  bits.push(enabled
    ? '<span class="badge badge-ok">Automatic backup ON</span>'
    : '<span class="badge badge-idle">Automatic backup OFF</span>')
  if (j.scheduled) bits.push('<span class="badge badge-ok">scheduled</span>')
  if (j.location) bits.push('runs: <strong>' + j.location + '</strong>')

  if (!granted) {
    bits.push('<span class="badge badge-warn">grant “schedule_backup” in App Settings</span>')
  } else if (!canRunHere) {
    bits.push('<span class="badge badge-warn">no compute available — admin must trust the job locally, or connect a serverless cloud</span>')
  }

  els.statusLine.innerHTML = bits.join(' · ')
  els.toggleHint.textContent = enabled
    ? 'Runs hourly while backing up older mail, then about once a day to catch new mail once the archive is complete.'
    : 'Turn on to back up in the background. While off, scheduled runs do nothing — your manual “Run Backup Now” still works.'
}

/** Flip the master switch: persist the flag AND start/stop the recurring schedule. */
async function onToggle () {
  const on = els.toggle.checked
  els.toggle.disabled = true
  els.toggleHint.textContent = on ? 'Enabling…' : 'Disabling…'
  try {
    await savePrefFlag(on)
    try {
      if (on) await freezr.jobs.schedule(JOB_NAME)
      else await freezr.jobs.unschedule(JOB_NAME)
    } catch (schedErr) {
      // The flag is the real kill switch; scheduling is best-effort. Surface but don't revert.
      console.warn('schedule/unschedule failed', schedErr)
      els.runStatus.textContent = 'Saved the switch, but could not ' + (on ? 'start' : 'stop') +
        ' the schedule: ' + (schedErr.message || schedErr)
    }
  } catch (err) {
    els.runStatus.textContent = '✗ ' + (err.message || err)
    els.toggle.checked = !on // revert on a hard failure
  } finally {
    await refresh()
  }
}

/** Run one cycle right now. force:true so it works even while automatic backup is OFF (testing). */
async function onRunNow () {
  els.runBtn.disabled = true
  els.runStatus.textContent = 'Running one backup cycle…'
  try {
    // Match the manifest's backup job resources for on-demand runs (run-now's maxRuntime/memoryMb come
    // from the request, not the manifest). 1024MB so attachment-heavy backfill batches don't OOM the
    // serverless function; 300s so a full batch + new-mail poll has time to finish.
    const res = await freezr.jobs.run(JOB_NAME, { force: true }, { maxRuntime: '300s', memoryMb: 1024 })
    if (res && res.ok) {
      const r = res.result || {}
      if (r.skipped) els.runStatus.textContent = 'Job ran but skipped (' + r.skipped + ').'
      else els.runStatus.textContent = '✓ Processed ' + (r.processed || 0) + ' account(s). ' +
        summarise(r.accounts) + ' (' + (res.durationMs || 0) + 'ms)'
    } else {
      els.runStatus.textContent = '✗ ' + ((res && res.error) || 'job failed')
    }
  } catch (err) {
    els.runStatus.textContent = jobRunMessage(err)
  } finally {
    els.runBtn.disabled = false
    if (typeof window.refreshStatusPage === 'function') window.refreshStatusPage()
  }
}

/**
 * Turn a thrown freezr.jobs.run error into a user-facing line.
 * A 503 with no error body is NOT an actionable failure: the run request just
 * couldn't complete synchronously (a long backfill batch, or the runner was busy)
 * — the job typically keeps running server-side. Report that softly rather than as
 * a red ✗, and never render a bare error object ("[object Object]").
 */
function jobRunMessage (err) {
  const status = err && err.response && err.response.status
  const data = (err && err.errorData) || {}
  const detail = data.error || data.message || (err && err.message)
  if (status === 503 && !detail) {
    return '⏳ Backup is running in the background — refresh in a moment to see updated progress.'
  }
  return '✗ ' + (detail || ('request failed' + (status ? ' (' + status + ')' : '')))
}

function summarise (accounts) {
  if (!accounts || !accounts.length) return 'Nothing to do.'
  return accounts.map(a => {
    if (a.error) return a.accId + ': error'
    if (a.reauth) return a.accId + ': needs re-auth'
    if (a.skipped) return a.accId + ': ' + a.skipped
    const parts = []
    if (a.archived != null) parts.push(a.archived + ' archived')
    if (a.newMail) parts.push(a.newMail + ' new')
    return a.accId + ': ' + (parts.join(', ') || 'up to date')
  }).join(' · ')
}

// ── prefs helpers (read/merge/upsert so we never clobber other settings) ────────
async function readPrefs () {
  try { return (await freezr.read('prefs', PREFS_ID)) || {} } catch (err) { return {} }
}

async function savePrefFlag (on) {
  const current = await readPrefs()
  const merged = { ...current, auto_backup_enabled: !!on }
  delete merged._id
  delete merged._date_modified
  return await freezr.create('prefs', merged, { data_object_id: PREFS_ID, upsert: true })
}

async function pingJob () {
  try { return await freezr.jobs.ping() } catch (err) { return null }
}
