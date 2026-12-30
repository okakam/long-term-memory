// 書き出したbundleと、新環境から読み戻した内容の全件照合(入出力なし)。結果は件数だけを持つ。
import type { MigrationDocument } from '@/lib/migration/format';

import { tableRows, type D1Table } from './d1-sql';
import { canonicalJson, type MigrationBundle } from './transform';

export interface NewSide {
  /** R2の全object。key → R2が保存したsha256。 */
  objects: Map<string, string>;
  /** project ID → DOの全文書。 */
  documents: Map<string, MigrationDocument[]>;
  /** project ID → 記憶の文書数と、検索indexの件数。 */
  index: Map<string, { documents: number; indexed: number }>;
  /** D1をまだ入れていないときはnull。 */
  tables: Record<D1Table, unknown[]> | null;
}

export interface Difference {
  target: string;
  missing: number;
  extra: number;
  changed: number;
}

const TABLE_KEYS: Record<D1Table, readonly string[]> = {
  projects: ['project_id'], project_members: ['project_id', 'user_id'], mcp_tokens: ['id'], telemetry_events: ['id'],
};

function diff(target: string, expected: Map<string, string>, actual: Map<string, string>): Difference[] {
  const missing = [...expected.keys()].filter((key) => !actual.has(key)).length;
  const extra = [...actual.keys()].filter((key) => !expected.has(key)).length;
  const changed = [...expected].filter(([key, value]) => actual.has(key) && actual.get(key) !== value).length;
  return missing + extra + changed === 0 ? [] : [{ target, missing, extra, changed }];
}

const documentMap = (projects: Iterable<[string, MigrationDocument[]]>): Map<string, string> => new Map(
  [...projects].flatMap(([project, documents]) => documents.map(({ path, data }) => [canonicalJson([project, path]), canonicalJson(data)])),
);

const rowMap = (rows: unknown[], keys: readonly string[]): Map<string, string> => new Map(
  (rows as Array<Record<string, unknown>>).map((row) => [canonicalJson(keys.map((key) => row[key] ?? null)), canonicalJson(row)]),
);

/** 差のある対象だけを返す。空なら全件一致。 */
export function compare(bundle: MigrationBundle, actual: NewSide): Difference[] {
  const projects = Object.entries(bundle.projects);
  const memoryCount = (documents: MigrationDocument[]) => documents.filter(({ path }) => /^projects\/[^/]+\/memories\/[^/]+$/.test(path)).length;
  const expectedIndex = projects.map(([project, documents]) => {
    const count = memoryCount(documents);
    return [project, canonicalJson({ documents: count, indexed: count })] as const;
  });
  const expectedRows = tableRows(bundle);
  const { tables } = actual;
  return [
    ...diff('objects', new Map(bundle.objects.map(({ key, sha256 }) => [key, sha256])), actual.objects),
    ...diff('documents', documentMap(projects), documentMap(actual.documents)),
    ...diff('index', new Map(expectedIndex), new Map([...actual.index].map(([project, counts]) => [project, canonicalJson(counts)]))),
    ...(tables === null ? [] : (Object.keys(TABLE_KEYS) as D1Table[]).flatMap((table) => (
      diff(table, rowMap(expectedRows[table], TABLE_KEYS[table]), rowMap(tables[table], TABLE_KEYS[table]))
    ))),
  ];
}
