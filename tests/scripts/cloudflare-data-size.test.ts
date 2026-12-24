import { describe, expect, it } from 'vitest';

import { summarizeDataSize } from '../../scripts/cloudflare/data-size';

describe('summarizeDataSize', () => {
  it('合計・最大と無料枠の比率を計算する', () => {
    const s = summarizeDataSize({
      projects: [
        { memories: 10, tombstones: 1, revisions: 4, markdownObjects: 12, markdownBytes: 5_000 },
        { memories: 30, tombstones: 0, revisions: 9, markdownObjects: 31, markdownBytes: 20_000 },
      ],
      telemetryEvents: 180_001,
      mcpTokens: 3,
      members: 4,
    });
    expect(s.projectCount).toBe(2);
    expect(s.totals.memories).toBe(40);
    expect(s.totals.tombstones).toBe(1);
    expect(s.totals.revisions).toBe(13);
    expect(s.totals.markdownObjects).toBe(43);
    expect(s.totals.markdownBytes).toBe(25_000);
    expect(s.totals.telemetryEvents).toBe(180_001);
    expect(s.maxPerProject).toEqual({ memories: 30, markdownBytes: 20_000 });
    expect(s.freeTier.r2BytesRatio).toBeCloseTo(25_000 / 10_000_000_000);
    expect(s.freeTier.telemetryImportDays).toBe(3);
  });

  it('projectがなくても0を返す', () => {
    const s = summarizeDataSize({ projects: [], telemetryEvents: 0, mcpTokens: 0, members: 0 });
    expect(s.maxPerProject).toEqual({ memories: 0, markdownBytes: 0 });
    expect(s.freeTier.telemetryImportDays).toBe(0);
  });

  it('結果のJSONにproject識別子のキーを持たない', () => {
    const json = JSON.stringify(summarizeDataSize({
      projects: [{ memories: 1, tombstones: 0, revisions: 0, markdownObjects: 1, markdownBytes: 1 }],
      telemetryEvents: 0,
      mcpTokens: 0,
      members: 0,
    }));
    expect(json).not.toMatch(/project_id|projectId|"name"/);
  });
});
