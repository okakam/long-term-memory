import { expect, test } from 'vitest';

import { FetchFailure } from '@/lib/maintenance/source-policy';
import { decodeSourceText, htmlToText, parseSourceContentType } from '@/lib/maintenance/source-text';

import { SHIFT_JIS_BYTES, SHIFT_JIS_TEXT, SOURCE_HTML_FIXTURE, SOURCE_HTML_TEXT } from './source-text-fixture';

// このtestはルート(Node)とcloudflare(workerd)の両方で実行する(cloudflare/vitest.config.tsのsharedRootTests)。

function failureCode(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    if (error instanceof FetchFailure) return error.code;
    throw error;
  }
}

test('HTMLから表示テキストだけを取り出す(分割前のNode fetcherと同じ出力)', () => {
  expect(htmlToText(SOURCE_HTML_FIXTURE)).toBe(SOURCE_HTML_TEXT);
});

test.each([
  ['text/html', { mediaType: 'text/html', charset: 'utf-8' }],
  ['TEXT/HTML; Charset="UTF-8"', { mediaType: 'text/html', charset: 'UTF-8' }],
  ['text/plain', { mediaType: 'text/plain', charset: 'utf-8' }],
  ['text/plain; charset=', { mediaType: 'text/plain', charset: 'utf-8' }],
  ["text/plain;format=flowed; charset = 'shift_jis'", { mediaType: 'text/plain', charset: 'shift_jis' }],
])('content-type %j を受け付ける', (value, expected) => {
  expect(parseSourceContentType(value)).toEqual(expected);
});

test.each([undefined, null, '', 'application/json', 'text/markdown', 'text/htmlx'])('content-type %j はcontent_typeで拒否する', (value) => {
  expect(failureCode(() => parseSourceContentType(value))).toBe('content_type');
});

test('charsetで復号し、HTMLだけをテキストにする', () => {
  const html = new TextEncoder().encode(SOURCE_HTML_FIXTURE);
  expect(decodeSourceText(html, { mediaType: 'text/html', charset: 'utf-8' })).toBe(SOURCE_HTML_TEXT);
  expect(decodeSourceText(html, { mediaType: 'text/plain', charset: 'utf-8' })).toBe(SOURCE_HTML_FIXTURE);
  expect(decodeSourceText(SHIFT_JIS_BYTES, { mediaType: 'text/plain', charset: 'Shift_JIS' })).toBe(SHIFT_JIS_TEXT);
});

test('復号できないcharsetはparse_errorにする', () => {
  expect(failureCode(() => decodeSourceText(new Uint8Array([0x61]), { mediaType: 'text/plain', charset: 'no-such-charset' })))
    .toBe('parse_error');
});
