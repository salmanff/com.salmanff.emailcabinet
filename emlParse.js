/**
 * emlParse.js — Minimal, tolerant MIME/EML parser for the search modal.
 *
 * Reads the locally-archived .eml back into a renderable shape — the app never
 * needs to call the mail server to display an archived message. Handles the
 * structures this app produces in eml.js (multipart/mixed, multipart/alternative,
 * single text/* parts), plus base64 / quoted-printable / 7bit / 8bit encodings.
 *
 * Returns:
 *   {
 *     bodyHtml, bodyText,                              // decoded body
 *     strippedRefs: [{ file_ref, filename, mime_type, size, cid }], // X-Freezr-Attachment pointers
 *     attachments:  [{ filename, mimeType, bytes, cid }]      // attachments embedded in the EML
 *   }
 * `cid` (Content-ID, no angle brackets) is present for inline images so a viewer can
 * re-link `<img src="cid:...">` references to the stored / embedded bytes.
 */

export function parseEml (text) {
  const result = { bodyHtml: '', bodyText: '', strippedRefs: [], attachments: [] }
  if (!text) return result

  const { headers, body } = splitHeadersBody(text)
  const { map, raw } = parseHeaders(headers)

  raw.filter(h => h.key === 'x-freezr-attachment').forEach(h => {
    result.strippedRefs.push(parseFreezrAtt(h.val))
  })

  walkPart(map['content-type'] || 'text/plain', map, body, result)
  return result
}

// ── Structure ─────────────────────────────────────────────────────────────────
function splitHeadersBody (text) {
  const m = /\r\n\r\n|\n\n/.exec(text)
  if (!m) return { headers: text, body: '' }
  return { headers: text.slice(0, m.index), body: text.slice(m.index + m[0].length) }
}

function parseHeaders (block) {
  // Unfold continuation lines (a header value wrapped onto indented lines).
  const unfolded = String(block || '').replace(/\r?\n[ \t]+/g, ' ')
  const map = {}
  const raw = []
  unfolded.split(/\r?\n/).forEach(line => {
    const idx = line.indexOf(':')
    if (idx === -1) return
    const key = line.slice(0, idx).trim().toLowerCase()
    const val = line.slice(idx + 1).trim()
    raw.push({ key, val })
    if (map[key] === undefined) map[key] = val   // first value wins
  })
  return { map, raw }
}

function walkPart (contentType, headerMap, body, result) {
  const ct = (contentType || '').toLowerCase()

  if (ct.startsWith('multipart/')) {
    const boundary = paramOf(contentType, 'boundary')
    if (!boundary) return
    splitParts(body, boundary).forEach(seg => {
      const { headers, body: pbody } = splitHeadersBody(seg)
      const { map } = parseHeaders(headers)
      walkPart(map['content-type'] || 'text/plain', map, pbody, result)
    })
    return
  }

  const disposition = (headerMap['content-disposition'] || '').toLowerCase()
  const encoding    = headerMap['content-transfer-encoding'] || ''
  const filename    = paramOf(headerMap['content-disposition'], 'filename') ||
                      paramOf(contentType, 'name')
  const isAttachment = disposition.startsWith('attachment') || !!filename

  if (isAttachment) {
    let bytes
    if (encoding.toLowerCase() === 'base64') bytes = base64ToBytes(body)
    else bytes = new TextEncoder().encode(body)
    result.attachments.push({
      filename: filename || 'attachment',
      mimeType: ct.split(';')[0].trim() || 'application/octet-stream',
      bytes,
      cid: stripAngles(headerMap['content-id'])
    })
    return
  }

  const decoded = decodeContent(body, encoding, paramOf(contentType, 'charset'))
  if (ct.startsWith('text/html')) { if (!result.bodyHtml) result.bodyHtml = decoded }
  else if (ct.startsWith('text/plain')) { if (!result.bodyText) result.bodyText = decoded }
}

function splitParts (body, boundary) {
  const segments = String(body || '').split('--' + boundary)
  const parts = []
  for (let i = 1; i < segments.length; i++) {
    let seg = segments[i]
    if (seg.startsWith('--')) break          // closing boundary "--boundary--"
    seg = seg.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
    parts.push(seg)
  }
  return parts
}

// ── Decoders ──────────────────────────────────────────────────────────────────
function decodeContent (body, encoding, charset) {
  const enc = (encoding || '').toLowerCase()
  if (enc === 'base64') return bytesToText(base64ToBytes(body), charset)
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body, charset)
  return body   // 7bit / 8bit / none — already text
}

function base64ToBytes (b64) {
  const clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '')
  const bin = atob(clean)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

function bytesToText (bytes, charset) {
  try { return new TextDecoder(charset || 'utf-8').decode(bytes) }
  catch (e) { return new TextDecoder('utf-8').decode(bytes) }
}

function decodeQuotedPrintable (str, charset) {
  const s = String(str || '').replace(/=\r?\n/g, '')   // soft line breaks
  const out = []
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) {
      out.push(parseInt(s.substr(i + 1, 2), 16)); i += 2
    } else {
      out.push(s.charCodeAt(i) & 0xff)
    }
  }
  return bytesToText(new Uint8Array(out), charset)
}

// ── Header param helpers ────────────────────────────────────────────────────────
function paramOf (headerValue, name) {
  const re = new RegExp(name + '\\s*=\\s*"?([^";]+)"?', 'i')
  const m = re.exec(headerValue || '')
  return m ? m[1].trim() : null
}

function parseFreezrAtt (val) {
  return {
    file_ref: paramOf(val, 'id') || '',
    filename: paramOf(val, 'filename') || '',
    mime_type: paramOf(val, 'mime') || '',
    size: Number(paramOf(val, 'size')) || 0,
    cid: paramOf(val, 'cid') || null
  }
}

/** Strip surrounding angle brackets from a Content-ID value (→ null when empty). */
function stripAngles (v) {
  return v ? (String(v).replace(/^</, '').replace(/>$/, '').trim() || null) : null
}
