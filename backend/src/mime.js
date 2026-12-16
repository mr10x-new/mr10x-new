// Minimal MIME reader for mail that arrives on Mr10x's own mail domain (ownmail.js).
// It only needs what code extraction and the seller's inbox view need: the decoded subject,
// the sender, and the readable text of the message (text/plain, else text/html without tags).
// Bounded everywhere: input is capped by the caller and recursion depth is limited.

function decodeCharset(buf, charset) {
  const cs = String(charset || 'utf-8').toLowerCase().replace(/^"|"$/g, '');
  try { return new TextDecoder(cs, { fatal: false }).decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

function qpToBuffer(s) {
  const out = [];
  const src = s.replace(/=\r?\n/g, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(src.slice(i + 1, i + 3))) { out.push(parseInt(src.slice(i + 1, i + 3), 16)); i += 2; }
    else { const code = src.charCodeAt(i); if (code < 256) out.push(code); else out.push(...Buffer.from(c, 'utf8')); }
  }
  return Buffer.from(out);
}

/** RFC 2047 encoded words: =?utf-8?B?...?= / =?utf-8?Q?...?= */
export function decodeWords(s) {
  return String(s || '').replace(/\?=\s+=\?/g, '?==?').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, cs, enc, txt) => {
    try {
      const buf = enc.toUpperCase() === 'B' ? Buffer.from(txt, 'base64') : qpToBuffer(txt.replace(/_/g, ' '));
      return decodeCharset(buf, cs);
    } catch { return txt; }
  });
}

function splitHead(raw) {
  const m = raw.match(/\r?\n\r?\n/);
  if (!m) return { head: raw, body: '' };
  return { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) };
}

function parseHeaders(head) {
  const h = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!(k in h)) h[k] = line.slice(i + 1).trim(); }
  }
  return h;
}

function param(v, name) {
  for (const part of String(v || '').split(';').slice(1)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim().toLowerCase() === name) return part.slice(i + 1).trim().replace(/^"|"$/g, '');
  }
  return undefined;
}

function decodeBody(body, headers) {
  const enc = String(headers['content-transfer-encoding'] || '').toLowerCase();
  const charset = param(headers['content-type'], 'charset');
  let buf;
  if (enc === 'base64') buf = Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  else if (enc === 'quoted-printable') buf = qpToBuffer(body);
  else buf = Buffer.from(body, 'latin1');
  return decodeCharset(buf, charset);
}

export function htmlToText(html) {
  return String(html)
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, txt) => `${txt} ( ${href} )`)
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

function collect(raw, depth, acc) {
  if (depth > 6) return;
  const { head, body } = splitHead(raw);
  const h = parseHeaders(head);
  const ct = String(h['content-type'] || 'text/plain').toLowerCase();
  if (ct.startsWith('multipart/')) {
    const b = param(h['content-type'], 'boundary');
    if (!b) return;
    const parts = body.split('--' + b);
    for (const p of parts.slice(1)) {
      if (p.startsWith('--')) break;
      collect(p.replace(/^\r?\n/, ''), depth + 1, acc);
    }
  } else if (ct.startsWith('text/plain') && !acc.plain) {
    acc.plain = decodeBody(body, h);
  } else if (ct.startsWith('text/html') && !acc.html) {
    acc.html = decodeBody(body, h);
  }
}

/** @returns {{subject: string, from: string, text: string}} */
export function parseMime(raw) {
  const src = String(raw || '');
  const h = parseHeaders(splitHead(src).head);
  const acc = { plain: '', html: '' };
  collect(src, 0, acc);
  const text = (acc.plain && acc.plain.trim()) ? acc.plain : htmlToText(acc.html || '');
  return {
    subject: decodeWords(h.subject || '').slice(0, 300),
    from: decodeWords(h.from || '').slice(0, 200),
    text: text.trim().slice(0, 40_000),
  };
}
