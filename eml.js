/**
 * eml.js — Pure helpers for building EML files and encoding attachments.
 * No freezr/DOM dependencies beyond btoa/File-compatible strings.
 */

const CRLF = '\r\n'

/** Make a filesystem/URL-safe name from an arbitrary id. */
export function safeName (s) {
  return String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'item'
}

/** Like safeName but preserves dots so file extensions survive (e.g. march.pdf). */
export function safeFileName (s) {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'file'
}

/** YYYY-MM folder from a received-at timestamp (ms); 'no-date' when unknown. */
export function monthFolder (receivedAt) {
  const t = Number(receivedAt)
  if (!t) return 'no-date'
  const d = new Date(t)
  if (isNaN(d.getTime())) return 'no-date'
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0')
}

/** UTF-8 byte length of a string (0 for empty/nullish). */
export function byteLength (str) {
  if (!str) return 0
  return new TextEncoder().encode(String(str)).length
}

/** Crudely strip HTML to readable text for word extraction (not for display). */
export function htmlToText (html) {
  if (!html) return ''
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Build a deduped, lowercased array of "interesting" words for quick search.
 * @param {string[]} parts  Text fragments (e.g. [subject, bodyText]).
 * @param {object} opts     { minLen=5 (words must be LONGER than this), cap=1000 }
 * @returns {string[]} unique words, each length > minLen
 */
export function extractSearchWords (parts = [], opts = {}) {
  const minLen = opts.minLen != null ? opts.minLen : 5
  const cap = opts.cap != null ? opts.cap : 1000
  const text = parts.filter(Boolean).join(' ').toLowerCase()
  const words = text.match(/[a-z0-9]+/g) || []
  const set = new Set()
  for (const w of words) {
    if (w.length > minLen) {
      set.add(w)
      if (set.size >= cap) break
    }
  }
  return [...set]
}

/**
 * Largest a cid-referenced inline image can be and still be treated as a decorative
 * signature/logo (and therefore NOT counted as a real attachment). Tunable.
 */
export const INLINE_IMAGE_MAX_BYTES = 20 * 1024

/**
 * Decide whether an attachment is a decorative inline signature image — the small logos
 * and icons people put in signatures that otherwise make every email look like it has an
 * attachment. ALL three must hold:
 *   1. its Content-ID is referenced by a cid: link in the body (renders inside the message),
 *   2. it is an image, and
 *   3. it is small (< INLINE_IMAGE_MAX_BYTES).
 * A large inline image (a real photo placed in-body), a non-image, or anything not
 * cid-referenced is a REAL attachment. Size 0/unknown is treated as real (conservative).
 * @param {string} cid          Content-ID (no angle brackets).
 * @param {string} mimeType
 * @param {number} sizeBytes
 * @param {Set<string>} referencedCidSet  Output of referencedCids(bodyHtml).
 */
export function isDecorativeInlineImage (cid, mimeType, sizeBytes, referencedCidSet) {
  if (!cid || !referencedCidSet || !referencedCidSet.has(cid)) return false
  if (!/^image\//i.test(String(mimeType || ''))) return false
  const size = Number(sizeBytes) || 0
  return size > 0 && size < INLINE_IMAGE_MAX_BYTES
}

/**
 * Collect the set of Content-IDs that are actually referenced from body HTML via a
 * cid: link (img src, href, or CSS url()). These are the inline images that render
 * INSIDE the message — as opposed to genuine attachments (which may still carry a
 * Content-ID / inline disposition but are never cid-referenced in the body).
 * @returns {Set<string>} referenced Content-IDs, angle brackets stripped.
 */
export function referencedCids (bodyHtml) {
  const set = new Set()
  if (!bodyHtml) return set
  // Match cid: only when it sits in an attribute/url value (preceded by a quote or paren),
  // to avoid treating stray "cid:" text as a reference and over-excluding real attachments.
  const re = /["'(]\s*cid:([^"')\s>]+)/gi
  let m
  while ((m = re.exec(bodyHtml))) {
    let id = m[1]
    try { id = decodeURIComponent(id) } catch (e) { /* keep raw */ }
    id = id.replace(/^</, '').replace(/>$/, '').trim()
    if (id) set.add(id)
  }
  return set
}

/** Convert an ArrayBuffer to a base64 string (chunked to avoid call-stack limits). */
export function arrayBufferToBase64 (buf) {
  const bytes = new Uint8Array(buf)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function formatAddr (a) {
  if (!a) return ''
  if (typeof a === 'string') return a
  return a.name ? `"${a.name}" <${a.address || ''}>` : (a.address || '')
}

function formatAddrList (list) {
  if (!list) return ''
  if (!Array.isArray(list)) list = [list]
  return list.map(formatAddr).filter(Boolean).join(', ')
}

function chunk76 (b64) {
  return b64.replace(/.{76}/g, '$&' + CRLF)
}

/**
 * Build an EML (RFC 822) text body for a message.
 * @param {object} full  The full message from getMessage (bodyText/bodyHtml/...).
 * @param {object} meta  The list-row metadata (id, receivedAt, from, to, ...).
 * @param {object} opts  { strippedRefs:[{file_ref,filename,mime_type}], inlineAttachments:[{filename,mimeType,base64}] }
 * @returns {string} EML text
 */
export function buildEml (full, meta, opts = {}) {
  const { strippedRefs = [], inlineAttachments = [] } = opts
  const from = full.from || meta.from || {}
  const to   = full.to   || meta.to   || []
  const cc   = full.cc   || meta.cc   || []
  const subject  = full.subject || meta.subject || ''
  const date     = new Date(Number(meta.receivedAt || full.receivedAt || Date.now())).toUTCString()
  const bodyText = full.bodyText || ''
  const bodyHtml = full.bodyHtml || ''

  const headers = []
  headers.push('From: ' + formatAddr(from))
  if (to.length) headers.push('To: ' + formatAddrList(to))
  if (cc.length) headers.push('Cc: ' + formatAddrList(cc))
  headers.push('Subject: ' + subject)
  headers.push('Date: ' + date)
  headers.push('Message-ID: <' + (meta.id || '') + '>')
  headers.push('MIME-Version: 1.0')
  // For stripped attachments, record a recoverable pointer back to the stored file.
  // `cid` (Content-ID, no angle brackets) lets the viewer re-link inline images
  // referenced by `<img src="cid:...">` to the stored attachment bytes.
  strippedRefs.forEach(a => {
    headers.push(
      'X-Freezr-Attachment: id="' + (a.file_ref || '') +
      '"; filename="' + (a.filename || '') +
      '"; mime="' + (a.mime_type || '') + '"' +
      (a.size ? '; size="' + a.size + '"' : '') +
      (a.cid ? '; cid="' + a.cid + '"' : '')
    )
  })

  const part = bodyPart(bodyText, bodyHtml)

  if (inlineAttachments.length) {
    const mixed = 'mix_' + Math.random().toString(36).slice(2)
    const out = []
    out.push(headers.join(CRLF))
    out.push('Content-Type: multipart/mixed; boundary="' + mixed + '"')
    out.push('')
    out.push('--' + mixed)
    out.push('Content-Type: ' + part.contentType)
    out.push('')
    out.push(part.content)
    inlineAttachments.forEach(a => {
      out.push('--' + mixed)
      out.push('Content-Type: ' + (a.mimeType || 'application/octet-stream') + '; name="' + (a.filename || '') + '"')
      out.push('Content-Transfer-Encoding: base64')
      if (a.cid) out.push('Content-ID: <' + a.cid + '>')
      out.push('Content-Disposition: ' + (a.cid ? 'inline' : 'attachment') + '; filename="' + (a.filename || '') + '"')
      out.push('')
      out.push(chunk76(a.base64 || ''))
    })
    out.push('--' + mixed + '--')
    return out.join(CRLF)
  }

  return [
    headers.join(CRLF),
    'Content-Type: ' + part.contentType,
    '',
    part.content
  ].join(CRLF)
}

function bodyPart (bodyText, bodyHtml) {
  if (bodyText && bodyHtml) {
    const b = 'alt_' + Math.random().toString(36).slice(2)
    return {
      contentType: 'multipart/alternative; boundary="' + b + '"',
      content: [
        '--' + b,
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: 8bit',
        '',
        bodyText,
        '--' + b,
        'Content-Type: text/html; charset="utf-8"',
        'Content-Transfer-Encoding: 8bit',
        '',
        bodyHtml,
        '--' + b + '--'
      ].join(CRLF)
    }
  }
  if (bodyHtml) return { contentType: 'text/html; charset="utf-8"', content: bodyHtml }
  return { contentType: 'text/plain; charset="utf-8"', content: bodyText }
}