/**
 * searchModal.js — Message detail modal for the search page.
 * Renders entirely from the LOCAL archive: it reads the stored .eml, parses it,
 * and shows headers, the (sanitized) body, and attachments — never calling the
 * mail server. So it works for messages already deleted on the server too.
 *
 * Attachment sources, in order, all from the archive:
 *   1. X-Freezr-Attachment pointers in the .eml  → download the stored file.
 *   2. Attachments embedded inside the .eml       → download from parsed bytes.
 *   3. Fallback: the `files` collection            → only if the .eml can't be read.
 */

import { fetchEmlText, listLocalAttachments } from './searchData.js'
import { folderLabelsHtml } from './searchUi.js'
import { parseEml } from './emlParse.js'
import { referencedCids, isDecorativeInlineImage } from './eml.js'

// { accountId: { labelId: name } } — set once from search.js so the modal can show
// the mailboxes a message lives in with readable names.
let folderNameMaps = {}
export function setFolderNameMaps (maps) { folderNameMaps = maps || {} }

// ── DOM refs ────────────────────────────────────────────────────────────────────
const modal      = document.getElementById('msg-modal')
const subjectEl  = document.getElementById('modal-subject')
const metaEl     = document.getElementById('modal-meta')
const bodyEl     = document.getElementById('modal-body')
const attEl      = document.getElementById('modal-attachments')
const emlLink    = document.getElementById('modal-eml')

let blobUrls = []  // object URLs created this session, revoked on close

// ── Helpers ──────────────────────────────────────────────────────────────────────
function escHtml (s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
function isTrue (v) { return v === true || v === 'true' }

function fmtBytes (n) {
  n = Number(n) || 0
  if (n <= 0) return ''
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}

function fmtDate (ms) {
  const t = Number(ms)
  if (!t) return '—'
  const d = new Date(t)
  return isNaN(d.getTime()) ? '—' : d.toLocaleString()
}

/** Render an address or {address,name}[] list as a readable, escaped string. */
function fmtAddrList (list) {
  if (!list) return ''
  if (!Array.isArray(list)) list = [list]
  return list.map(a => {
    if (!a) return ''
    if (typeof a === 'string') return escHtml(a)
    return a.name
      ? `${escHtml(a.name)} &lt;${escHtml(a.address || '')}&gt;`
      : escHtml(a.address || '')
  }).filter(Boolean).join(', ')
}

/**
 * Download a stored userfile. The fileToken on a private-file URL expires after
 * ~10 minutes and the modal can stay open longer, so the token is minted fresh
 * at click time — never baked into an href at render time.
 */
async function downloadStoredFile (filePath, name) {
  const url = await freezr.utils.tokenizedFileUrl(filePath)
  const a = document.createElement('a')
  a.href = url
  a.download = name || 'attachment'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

function fileIcon (mime, filename) {
  const m = String(mime || '').toLowerCase()
  const ext = String(filename || '').split('.').pop().toLowerCase()
  if (m.startsWith('image/')) return '🖼'
  if (m === 'application/pdf' || ext === 'pdf') return '📄'
  if (m.includes('zip') || ['zip', 'rar', '7z', 'gz', 'tar'].includes(ext)) return '🗜'
  if (m.includes('word') || ['doc', 'docx'].includes(ext)) return '📝'
  if (m.includes('sheet') || ['xls', 'xlsx', 'csv'].includes(ext)) return '📊'
  return '📎'
}

// ── Body sanitizing (archived email HTML is still untrusted) ──────────────────────
function sanitize (html) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const kill = ['script', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'frame', 'frameset']
  kill.forEach(t => doc.querySelectorAll(t).forEach(n => n.remove()))
  doc.querySelectorAll('*').forEach(el => {
    ;[...el.attributes].forEach(a => {
      const n = a.name.toLowerCase()
      const v = String(a.value).toLowerCase().trim()
      if (n.startsWith('on')) el.removeAttribute(a.name)
      if ((n === 'href' || n === 'src' || n === 'poster' ||
           n === 'formaction' || n === 'xlink:href') &&
          (v.startsWith('javascript:') || v.startsWith('vbscript:') ||
           v.startsWith('data:text/html'))) {
        el.removeAttribute(a.name)
      }
    })
  })
  return doc.body ? doc.body.innerHTML : ''
}

/**
 * Map each inline-image Content-ID to a usable URL, all from the archive:
 *  - stripped attachments → the stored file's tokenized URL (private userfiles
 *    need a fileToken; the body renders in a Shadow DOM, which
 *    freezr.utils.refreshFileTokens() does NOT scan, so tokenize here explicitly)
 *  - embedded attachments → a blob URL built from the parsed bytes
 */
async function buildCidMap (parsed) {
  const map = {}
  if (!parsed) return map
  const stripped = (parsed.strippedRefs || []).filter(r => r.cid && r.file_ref)
  await Promise.all(stripped.map(async r => {
    try {
      map[r.cid] = await freezr.utils.tokenizedFileUrl(r.file_ref)
    } catch (err) {
      console.warn('Could not tokenize inline image', r.file_ref, err)
    }
  }))
  ;(parsed.attachments || []).forEach(a => {
    if (a.cid && a.bytes) {
      const url = URL.createObjectURL(new Blob([a.bytes], { type: a.mimeType || 'application/octet-stream' }))
      blobUrls.push(url)
      map[a.cid] = url
    }
  })
  return map
}

/** Rewrite <img src="cid:..."> references to their archived URLs. */
function relinkInlineImages (shadow, cidMap) {
  shadow.querySelectorAll('img[src]').forEach(img => {
    const src = img.getAttribute('src') || ''
    if (!/^cid:/i.test(src)) return
    const cid = decodeURIComponent(src.slice(4)).replace(/^</, '').replace(/>$/, '').trim()
    if (cidMap[cid]) {
      img.setAttribute('src', cidMap[cid])
    } else {
      img.removeAttribute('src')
      img.setAttribute('alt', img.getAttribute('alt') || '[inline image not in archive]')
    }
  })
}

/** Render the parsed body into a fresh Shadow DOM host (scopes the email's CSS). */
async function renderBody (parsed) {
  bodyEl.innerHTML = ''
  const host = document.createElement('div')
  bodyEl.appendChild(host)

  if (parsed && parsed.bodyHtml) {
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML =
      '<style>:host{all:initial}*{max-width:100%}a{color:#2563eb}img{max-width:100%;height:auto}' +
      'body,div,p,span,td{font-family:system-ui,sans-serif;line-height:1.5}</style>' +
      sanitize(parsed.bodyHtml)
    shadow.querySelectorAll('a[href]').forEach(a => {
      a.setAttribute('target', '_blank')
      a.setAttribute('rel', 'noopener noreferrer')
    })
    relinkInlineImages(shadow, await buildCidMap(parsed))
  } else if (parsed && parsed.bodyText) {
    const pre = document.createElement('pre')
    pre.className = 'ec-modal-pre'
    pre.textContent = parsed.bodyText
    host.appendChild(pre)
  } else {
    host.innerHTML = '<div class="ec-modal-muted">No body content in the archived copy.</div>'
  }
}

// ── Open / close ──────────────────────────────────────────────────────────────────
function isOpen () { return modal.style.display !== 'none' }

export function initMessageModal () {
  if (!modal) return
  modal.querySelectorAll('[data-close]').forEach(el =>
    el.addEventListener('click', closeModal))
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && isOpen()) closeModal()
  })
  if (emlLink) {
    emlLink.addEventListener('click', async e => {
      e.preventDefault()
      const path = emlLink.dataset.filePath
      if (!path) return
      try {
        await downloadStoredFile(path, emlLink.getAttribute('download') || 'email.eml')
      } catch (err) {
        console.warn('Could not download .eml', err)
      }
    })
  }
}

function closeModal () {
  modal.style.display = 'none'
  modal.setAttribute('aria-hidden', 'true')
  document.body.style.overflow = ''
  bodyEl.innerHTML = ''
  attEl.innerHTML = ''
  blobUrls.forEach(u => URL.revokeObjectURL(u))
  blobUrls = []
}

export async function openMessageModal (msg) {
  if (!modal || !msg) return

  // ── Header ──
  const star = isTrue(msg.is_starred) ? ' <span style="color:#f59e0b">★</span>' : ''
  subjectEl.innerHTML = escHtml(msg.subject || '(no subject)') + star

  const from = msg.from_name
    ? `${escHtml(msg.from_name)} &lt;${escHtml(msg.from_address || '')}&gt;`
    : escHtml(msg.from_address || '—')
  const toStr = fmtAddrList(msg.to_addresses)
  const ccStr = fmtAddrList(msg.cc_addresses)

  const rows = []
  rows.push(`<div class="ec-mrow"><span class="ec-mlabel">From</span><span>${from}</span></div>`)
  if (toStr) rows.push(`<div class="ec-mrow"><span class="ec-mlabel">To</span><span>${toStr}</span></div>`)
  if (ccStr) rows.push(`<div class="ec-mrow"><span class="ec-mlabel">Cc</span><span>${ccStr}</span></div>`)
  rows.push(`<div class="ec-mrow"><span class="ec-mlabel">Received</span><span>${fmtDate(msg.received_at)}</span></div>`)
  // Archive time is when WE backed it up — shown separately so it's never confused with
  // the received date (they can be far apart for older mail caught during a backfill).
  if (Number(msg.synced_at)) {
    rows.push(`<div class="ec-mrow"><span class="ec-mlabel">Archived</span><span>${fmtDate(msg.synced_at)}</span></div>`)
  }
  rows.push(`<div class="ec-mrow"><span class="ec-mlabel">Account</span><span>${escHtml(msg.account_id || '')}</span></div>`)
  const foldersHtml = folderLabelsHtml(msg.folders, folderNameMaps[msg.account_id])
  if (foldersHtml) {
    rows.push(`<div class="ec-mrow"><span class="ec-mlabel">Mailboxes</span><span class="ec-folder-list">${foldersHtml}</span></div>`)
  }
  if (Number(msg.total_size)) {
    rows.push(`<div class="ec-mrow"><span class="ec-mlabel">Size</span><span>${fmtBytes(msg.total_size)}</span></div>`)
  }
  if (isTrue(msg.provider_deleted)) {
    rows.push('<div class="ec-mrow"><span class="ec-mlabel"></span><span class="msg-deleted-tag">🗑 deleted on server</span></div>')
  }
  metaEl.innerHTML = rows.join('')

  // ── .eml download (tokenized at click time — see downloadStoredFile) ──
  if (msg.eml_path) {
    emlLink.dataset.filePath = msg.eml_path
    emlLink.href = '#'
    emlLink.setAttribute('download', (msg.subject || 'email').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) + '.eml')
    emlLink.style.display = 'inline-block'
  } else {
    delete emlLink.dataset.filePath
    emlLink.style.display = 'none'
  }

  // ── Show, lock scroll ──
  bodyEl.innerHTML = '<div class="freezr-spinner-overlay"><div class="freezr-spinner"></div></div>'
  attEl.innerHTML = ''
  modal.style.display = 'flex'
  modal.setAttribute('aria-hidden', 'false')
  document.body.style.overflow = 'hidden'
  modal.querySelector('.ec-modal-panel').scrollTop = 0

  // ── Read + parse the archived .eml, then render body + attachments ──
  const parsed = await loadArchive(msg)
  await renderAttachments(msg, parsed)
}

// ── Archive read ──────────────────────────────────────────────────────────────────
async function loadArchive (msg) {
  if (!msg.eml_path) {
    bodyEl.innerHTML = '<div class="ec-notice">No archived copy is on file for this message.</div>'
    return null
  }
  try {
    const text = await fetchEmlText(msg.eml_path)
    const parsed = parseEml(text)
    await renderBody(parsed)
    return parsed
  } catch (err) {
    console.warn('Could not load archived EML', err)
    bodyEl.innerHTML =
      '<div class="ec-notice">Could not read the archived email (' +
      escHtml(err.message || 'unavailable') +
      '). Use the “Download .eml” button below.</div>'
    return null
  }
}

// ── Attachments ───────────────────────────────────────────────────────────────────
async function renderAttachments (msg, parsed) {
  const allStripped = (parsed && parsed.strippedRefs) || []
  const allEmbedded = (parsed && parsed.attachments) || []
  // Only small DECORATIVE signature images are hidden from the download list: cid-referenced
  // in the body, image/*, and < INLINE_IMAGE_MAX_BYTES. A large inline photo, a non-image, or an attachment
  // that merely carries a Content-ID but isn't referenced (e.g. an Apple Mail / Outlook
  // inline-disposition PDF) is a real attachment and stays listed.
  const refCids = referencedCids(parsed && parsed.bodyHtml)
  const stripped = allStripped.filter(r => !isDecorativeInlineImage(r.cid, r.mime_type, r.size, refCids))
  const embedded = allEmbedded.filter(a => !isDecorativeInlineImage(a.cid, a.mimeType, a.bytes ? a.bytes.length : 0, refCids))

  if (stripped.length) { renderStripped(stripped); return }
  if (embedded.length) { renderEmbedded(embedded); return }

  // The .eml parsed fine but every attachment was a decorative inline image → nothing to list.
  if (allStripped.length || allEmbedded.length) { attEl.innerHTML = ''; return }

  if (!isTrue(msg.has_attachments)) { attEl.innerHTML = ''; return }

  // Fallback: the .eml gave us nothing usable — query the files collection. We can't verify
  // body references here, so list everything rather than risk hiding a real attachment.
  attEl.innerHTML = '<div class="ec-att-head"><span class="freezr-spinner"></span> Loading attachments…</div>'
  const local = await listLocalAttachments(msg.message_id, msg.account_id)
  if (local.length) {
    renderStripped(local.map(f => ({
      file_ref: f._id,
      filename: f.filename || (f._id || '').split('/').pop() || 'attachment',
      mime_type: f._mime_type,
      size: f._file_size
    })))
    return
  }
  attEl.innerHTML = '<div class="ec-att-empty">📎 This message has attachments, but none were found in your archive.</div>'
}

function attHeader (n) {
  return `<div class="ec-att-head">📎 ${n} attachment${n === 1 ? '' : 's'}</div>`
}

/** Stripped attachments / file records: download the stored bytes by file path. */
function renderStripped (refs) {
  attEl.innerHTML = attHeader(refs.length) + refs.map((r, i) => {
    const name = r.filename || (r.file_ref || '').split('/').pop() || 'attachment'
    const size = r.size ? `<span class="ec-att-size">${fmtBytes(r.size)}</span>` : ''
    return `
      <div class="ec-att">
        <span class="ec-att-icon">${fileIcon(r.mime_type, name)}</span>
        <span class="ec-att-name" title="${escHtml(name)}">${escHtml(name)}</span>
        ${size}
        <button class="btn btn-secondary btn-sm ec-att-stored-dl" data-idx="${i}">⬇ Download</button>
      </div>`
  }).join('')

  attEl.querySelectorAll('.ec-att-stored-dl').forEach(btn => {
    btn.addEventListener('click', async () => {
      const r = refs[Number(btn.dataset.idx)]
      if (!r || !r.file_ref) return
      const name = r.filename || (r.file_ref || '').split('/').pop() || 'attachment'
      try {
        btn.disabled = true
        await downloadStoredFile(r.file_ref, name)
      } catch (err) {
        console.warn('Could not download attachment', r.file_ref, err)
      } finally {
        btn.disabled = false
      }
    })
  })
}

/** Attachments embedded in the .eml: build a blob from parsed bytes on click. */
function renderEmbedded (atts) {
  attEl.innerHTML = attHeader(atts.length) + atts.map((a, i) => `
      <div class="ec-att">
        <span class="ec-att-icon">${fileIcon(a.mimeType, a.filename)}</span>
        <span class="ec-att-name" title="${escHtml(a.filename)}">${escHtml(a.filename)}</span>
        <span class="ec-att-size">${fmtBytes(a.bytes ? a.bytes.length : 0)}</span>
        <button class="btn btn-secondary btn-sm ec-att-dl" data-idx="${i}">⬇ Download</button>
      </div>`).join('')

  attEl.querySelectorAll('.ec-att-dl').forEach(btn => {
    btn.addEventListener('click', () => {
      const att = atts[Number(btn.dataset.idx)]
      const blob = new Blob([att.bytes], { type: att.mimeType || 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      blobUrls.push(url)
      const a = document.createElement('a')
      a.href = url
      a.download = att.filename || 'attachment'
      document.body.appendChild(a)
      a.click()
      a.remove()
    })
  })
}
