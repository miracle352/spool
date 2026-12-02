// Minimal XML helpers for the S3 wire format.
export const S3NS = 'http://s3.amazonaws.com/doc/2006-03-01/';

export function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    // XML 1.0 cannot carry most control characters; S3 clients ask for encoding-type=url when keys contain them.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, (c) => `&#x${c.charCodeAt(0).toString(16)};`);
}

/** el('Name', 'value') or el('Parent', [children...]) */
export function el(name, content) {
  if (content === undefined || content === null) return `<${name}/>`;
  if (Array.isArray(content)) return `<${name}>${content.join('')}</${name}>`;
  return `<${name}>${esc(content)}</${name}>`;
}

export function doc(root, children, ns = S3NS) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root}${ns ? ` xmlns="${ns}"` : ''}>${children.join('')}</${root}>`;
}

function unesc(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

/** All inner texts of <tag>...</tag> blocks (non-nested use only). */
export function blocks(xml, tag) {
  const re = new RegExp(`<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${tag}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

export function text(xml, tag) {
  const b = blocks(xml, tag);
  return b.length ? unesc(b[0].trim()) : undefined;
}

export const isoDate = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '.000Z');
export const httpDate = (ms) => new Date(ms).toUTCString();
