// Cloudflare移行の無料枠判定に使う、本番データ規模の集計。
// 結果はpublicリポジトリの文書へ転記するため、project識別子を一切持たない。

export interface ProjectDataSize {
  memories: number;
  tombstones: number;
  revisions: number;
  markdownObjects: number;
  markdownBytes: number;
}

export interface DataSizeInput {
  projects: ProjectDataSize[];
  telemetryEvents: number;
  mcpTokens: number;
  members: number;
}

export interface DataSizeSummary {
  projectCount: number;
  totals: ProjectDataSize & { telemetryEvents: number; mcpTokens: number; members: number };
  maxPerProject: { memories: number; markdownBytes: number };
  freeTier: { r2BytesRatio: number; telemetryImportDays: number };
}

const R2_FREE_BYTES = 10_000_000_000;
// D1 Freeの書き込み10万行/日のうち、通常運用の書き込みに1万行を残す。
const TELEMETRY_IMPORT_ROWS_PER_DAY = 90_000;

function sum(projects: ProjectDataSize[], key: keyof ProjectDataSize): number {
  return projects.reduce((total, project) => total + project[key], 0);
}

function max(projects: ProjectDataSize[], key: keyof ProjectDataSize): number {
  return projects.reduce((largest, project) => Math.max(largest, project[key]), 0);
}

export function summarizeDataSize(input: DataSizeInput): DataSizeSummary {
  const { projects } = input;
  const markdownBytes = sum(projects, 'markdownBytes');
  return {
    projectCount: projects.length,
    totals: {
      memories: sum(projects, 'memories'),
      tombstones: sum(projects, 'tombstones'),
      revisions: sum(projects, 'revisions'),
      markdownObjects: sum(projects, 'markdownObjects'),
      markdownBytes,
      telemetryEvents: input.telemetryEvents,
      mcpTokens: input.mcpTokens,
      members: input.members,
    },
    maxPerProject: { memories: max(projects, 'memories'), markdownBytes: max(projects, 'markdownBytes') },
    freeTier: {
      r2BytesRatio: markdownBytes / R2_FREE_BYTES,
      telemetryImportDays: Math.ceil(input.telemetryEvents / TELEMETRY_IMPORT_ROWS_PER_DAY),
    },
  };
}
