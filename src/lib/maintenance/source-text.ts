// Workers-safe: 出典URLの応答本文をテキストへ変換する。
// curatorのrunnerのfetcher(`source-fetcher.ts`)とWorkerのfetcher(`cloudflare/src/maintenance/source-fetcher.ts`)が
// 共有し、同じ応答から同じtextとcontent hashを作る。Workerはrunnerが送ったhashを取り直した結果と比べるので、
// 両者の変換がずれると、その出典を根拠にした提案は反映されない。

import { FetchFailure } from '@/lib/maintenance/source-policy';

export interface SourceContentType {
  mediaType: 'text/html' | 'text/plain';
  charset: string;
}

/** `Content-Type`を検査する。text/htmlとtext/plainだけを受け、charsetがなければutf-8とする。 */
export function parseSourceContentType(value: string | null | undefined): SourceContentType {
  if (!value) throw new FetchFailure('content_type');
  const [rawType, ...parameters]: string[] = value.split(';');
  const type = rawType?.trim().toLowerCase();
  if (type !== 'text/html' && type !== 'text/plain') throw new FetchFailure('content_type');
  const charsetParameter = parameters.map((item) => item.trim()).find((item) => /^charset\s*=/i.test(item));
  const charset = charsetParameter?.slice(charsetParameter.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '') || 'utf-8';
  return { mediaType: type, charset };
}

function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"', copy: '©', reg: '®',
    ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  };
  return input.replace(/&(#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/gi, (entity, name: string) => {
    if (name[0] === '#') {
      const isHex = name[1]?.toLowerCase() === 'x';
      const codePoint = Number.parseInt(name.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return '\uFFFD';
      return String.fromCodePoint(codePoint);
    }
    return named[name.toLowerCase()] ?? entity;
  });
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let index = start; index < html.length; index += 1) {
    const character = html[index]!;
    if (quote !== null) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '>') return index;
  }
  return -1;
}

/** HTMLから表示テキストを取り出す。script・style・template・noscriptとcommentは捨て、block要素を改行にする。 */
export function htmlToText(html: string): string {
  const pieces: string[] = [];
  let cursor = 0;
  while (cursor < html.length) {
    const opening = html.indexOf('<', cursor);
    if (opening < 0) { pieces.push(html.slice(cursor)); break; }
    if (opening > cursor) pieces.push(html.slice(cursor, opening));
    if (html.startsWith('<!--', opening)) {
      const closingComment = html.indexOf('-->', opening + 4);
      if (closingComment < 0) break;
      cursor = closingComment + 3;
      continue;
    }
    const tagEnd = findTagEnd(html, opening + 1);
    if (tagEnd < 0) break;
    const tagContents = html.slice(opening + 1, tagEnd);
    const parsed = tagContents.match(/^\s*(\/?)\s*([a-z][a-z\d:-]*)/i);
    cursor = tagEnd + 1;
    if (!parsed) continue;
    const isClosing = parsed[1] === '/';
    const tagName = parsed[2]!.toLowerCase();
    if (!isClosing && ['script', 'style', 'template', 'noscript'].includes(tagName)) {
      const close = new RegExp(`<\\/\\s*${tagName}\\s*>`, 'ig');
      close.lastIndex = cursor;
      const match = close.exec(html);
      if (!match) break;
      cursor = match.index + match[0].length;
      continue;
    }
    if (['address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
      'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
      'section', 'table', 'tr', 'ul'].includes(tagName)) pieces.push('\n');
  }
  return decodeHtmlEntities(pieces.join(''))
    .replace(/[\t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 復号済み(Content-Encodingを外した)本文をcharsetで文字列にし、HTMLならテキストにする。失敗はparse_error。 */
export function decodeSourceText(bytes: Uint8Array, content: SourceContentType): string {
  try {
    // ignoreBOMは既定値(false)と同じ。workers-typesの型が両方の指定を要求するので明示する。
    const text = new TextDecoder(content.charset, { fatal: false, ignoreBOM: false }).decode(bytes);
    return content.mediaType === 'text/html' ? htmlToText(text) : text;
  } catch {
    throw new FetchFailure('parse_error');
  }
}
