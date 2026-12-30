import type { MemorySummary } from '@/lib/memory/types';

type SummaryRow = Omit<MemorySummary, 'tags' | 'links'>;

/** 一覧のtags・linksは1文ずつで読む。IDはJSON配列1つで渡し、bind変数の上限に当たらないようにする。 */
export const SUMMARY_TAGS_SQL
  = 'SELECT memory_id, tag FROM tags WHERE memory_id IN (SELECT value FROM json_each(?)) ORDER BY rowid';
export const SUMMARY_LINKS_SQL
  = 'SELECT src_id, dst_name FROM links WHERE src_id IN (SELECT value FROM json_each(?)) ORDER BY rowid';

export type SummaryTagRow = { memory_id: string; tag: string };
export type SummaryLinkRow = { src_id: string; dst_name: string };

export function summaryIds(rows: SummaryRow[]): string {
  return JSON.stringify(rows.map((row) => row.id));
}

function groupBy<T>(items: T[], id: (item: T) => string, value: (item: T) => string): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const group = groups.get(id(item));
    if (group) group.push(value(item));
    else groups.set(id(item), [value(item)]);
  }
  return groups;
}

/** `rows`の順を保って組み立てる。tags・linksは渡された順(保存した順)のまま。 */
export function toSummaries(rows: SummaryRow[], tagRows: SummaryTagRow[], linkRows: SummaryLinkRow[]): MemorySummary[] {
  const tags = groupBy(tagRows, (item) => item.memory_id, (item) => item.tag);
  const links = groupBy(linkRows, (item) => item.src_id, (item) => item.dst_name);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    description: row.description,
    body_chars: Number(row.body_chars),
    updated_at: row.updated_at,
    tags: tags.get(row.id) ?? [],
    links: links.get(row.id) ?? [],
  }));
}
