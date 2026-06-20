import { renderNav } from './nav.js'

renderNav('prefs')

// ── Fixed record ID so preferences always upsert to the same document ─────────
const PREFS_ID = 'user_prefs'

// ── DOM refs ──────────────────────────────────────────────────────────────────
const fields = {
  batchSize:            document.getElementById('pref-batch-size'),
  order:                document.getElementById('pref-order'),
  folders:              document.getElementById('pref-folders'),
  deleteOnServerDelete: document.getElementById('pref-delete-on-server-delete'),
  stripAttachments:     document.getElementById('pref-strip-attachments'),
  compressEml:          document.getElementById('pref-compress-eml'),
}
const btnSave    = document.getElementById('btn-save-prefs')
const saveStatus = document.getElementById('prefs-save-status')

// ── Init ──────────────────────────────────────────────────────────────────────
init()

async function init () {
  try {
    const existing = await freezr.read('prefs', PREFS_ID)
    if (existing) populateForm(existing)
  } catch (err) {
    // No prefs record yet — defaults from HTML are fine
    if (err.status !== 404) console.warn('Could not load prefs', err)
  }
}

function populateForm (p) {
  if (p.batch_size !== undefined)               fields.batchSize.value               = p.batch_size
  if (p.order)                                  fields.order.value                   = p.order
  if (p.folders !== undefined)                  fields.folders.value                 = p.folders
  if (p.delete_on_server_delete !== undefined)  fields.deleteOnServerDelete.checked  = p.delete_on_server_delete
  if (p.strip_attachments !== undefined)        fields.stripAttachments.checked      = p.strip_attachments
}

function readForm () {
  return {
    batch_size:              parseInt(fields.batchSize.value, 10) || 50,
    folders:                 fields.folders.value.trim(),
    delete_on_server_delete: fields.deleteOnServerDelete.checked,
    strip_attachments:       fields.stripAttachments.checked,
  }
}

// ── Save ──────────────────────────────────────────────────────────────────────
btnSave.addEventListener('click', async () => {
  btnSave.disabled = true
  saveStatus.textContent = 'Saving…'
  try {
    await freezr.create('prefs', readForm(), {
      data_object_id: PREFS_ID,
      upsert: true,
    })
    saveStatus.textContent = '✓ Saved'
    setTimeout(() => { saveStatus.textContent = '' }, 3000)
  } catch (err) {
    saveStatus.textContent = '✗ Error: ' + err.message
    console.error('Prefs save error', err)
  } finally {
    btnSave.disabled = false
  }
})