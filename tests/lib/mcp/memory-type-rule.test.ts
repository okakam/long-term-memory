import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, test } from 'vitest';

import type { ToolContext } from '@/lib/mcp/context';
import { MEMORY_TYPE_RULE, registerWriteTools } from '@/lib/mcp/tools/write';

const read = (path: string) => readFileSync(resolve(import.meta.dirname, '../../..', path), 'utf8');

function descriptions(): Map<string, string> {
  const found = new Map<string, string>();
  const server = { registerTool: (name: string, config: { description: string }) => { found.set(name, config.description); } };
  registerWriteTools(server as unknown as McpServer, {} as ToolContext);
  return found;
}

test('型の選び方は、作業結果・利用者・外部の場所・進め方や汎用の知見・このprojectだけの事実の順に決める', () => {
  const order = ['`session`', '`user`', '`reference`', '`feedback`', '`project`'].map((type) => MEMORY_TYPE_RULE.indexOf(type));
  expect(order.every((position) => position >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((left, right) => left - right));
});

test.each([
  'remember_user_fact', 'remember_feedback', 'remember_project_fact', 'remember_reference', 'remember_session_summary',
])('%sの説明に型の選び方を含める', (tool) => {
  expect(descriptions().get(tool)).toContain(MEMORY_TYPE_RULE);
});

test('保存以外のtoolには型の選び方を繰り返さない', () => {
  for (const tool of ['update_memory', 'forget_memory', 'link_memories']) {
    expect(descriptions().get(tool)).not.toContain(MEMORY_TYPE_RULE);
  }
});

test.each(['skills/long-term-memory/SKILL.md', 'claude-config/claude-md-block.md', 'AGENTS.md'])('%sはtoolの説明と同じ型の選び方を載せる', (path) => {
  expect(read(path)).toContain(MEMORY_TYPE_RULE);
});

test('好みの保存先を、userとfeedbackの両方に案内しない', () => {
  expect(descriptions().get('remember_user_fact')).not.toMatch(/\(role, preferences/);
  expect(read('skills/long-term-memory/SKILL.md')).not.toContain('user: stable preferences and working style');
});

test('汎用の知見には確認したversionか日付を書くよう求める', () => {
  expect(descriptions().get('remember_feedback')).toContain('version or date');
  expect(read('skills/long-term-memory/SKILL.md')).toContain('version or date');
});
