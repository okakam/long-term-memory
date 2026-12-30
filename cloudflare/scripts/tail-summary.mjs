#!/usr/bin/env node
// `wrangler tail --format json`の出力から、呼び出し先ごとのCPU時間を集計する。
// 使い方: node cloudflare/scripts/tail-summary.mjs <tailの出力ファイル>
// 結果を文書へ書けるように、host・query・project名・記憶名・headerは出力しない。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * 整形されたJSONの連なりを読む。wranglerは各eventを行頭の`{`と`}`で囲んで出力する。
 * @param {string} text
 * @returns {Record<string, any>[]}
 */
export function parseTail(text) {
  return (text.match(/^\{$[\s\S]*?^\}$/gm) ?? []).map((item) => JSON.parse(item));
}

/** @param {Record<string, any>} event */
function targetOf(event) {
  const request = event.event?.request;
  if (event.executionModel === 'durableObject') return event.entrypoint ?? 'durableObject';
  if (request) {
    const path = new URL(request.url).pathname.replace(/\/(projects|p|memories|tokens|oauth-grants)\/[^/]+/g, '/$1/:id');
    return `${request.method} ${path}`;
  }
  return event.event?.cron ? 'scheduled' : 'other';
}

/** @param {number[]} sorted */
function median(sorted) {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * @param {Record<string, any>[]} events 届いた順
 * @returns {Array<{ target: string, count: number, first: number, p50: number, max: number, exceeded: number }>}
 */
export function summarizeTail(events) {
  /** @type {Map<string, Record<string, any>[]>} */
  const groups = new Map();
  for (const event of events) {
    const target = targetOf(event);
    groups.set(target, [...(groups.get(target) ?? []), event]);
  }
  return [...groups].map(([target, items]) => {
    const sorted = items.map((item) => Number(item.cpuTime)).sort((a, b) => a - b);
    return {
      target,
      count: items.length,
      first: Number(items[0].cpuTime),
      p50: median(sorted),
      max: sorted[sorted.length - 1],
      exceeded: items.filter((item) => item.outcome === 'exceededCpu').length,
    };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const events = file ? parseTail(readFileSync(file, 'utf8')) : [];
  if (events.length > 0) {
    console.table(summarizeTail(events));
  } else {
    // 空の表を出すと「超過0件」と誤読されるので、失敗として終える。
    process.stderr.write(file
      ? 'eventを1件も読めません。`wrangler tail --format json`の出力をそのまま渡してください\n'
      : '使い方: node cloudflare/scripts/tail-summary.mjs <tailの出力ファイル>\n');
    process.exitCode = 1;
  }
}
