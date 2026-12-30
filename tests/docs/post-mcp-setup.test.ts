import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const read = (relativePath: string) => readFileSync(resolve(root, relativePath), 'utf8');

test('Claude CodeとCodexで共有できるskillとinstruction blockを保持する', () => {
  const skill = read('skills/long-term-memory/SKILL.md');
  expect(skill).toContain('mcp__long-term-memory__*');
  expect(skill).toContain('Only `list_projects` and `setup_client_environment` omit `project_id`');
  expect(skill).not.toContain('The project_id comes from the MCP URL');
  expect(skill).toContain('search_memories');
  expect(skill).toContain('get_memory');
  expect(skill).toContain('get_memory_index');
  expect(skill).toContain('subagent');
  expect(skill).toContain('setup_client_environment');
  expect(skill).toContain('after MCP add/login');
  expect(skill).toContain('apply the returned guide/assets locally');
  expect(read('.agents/skills/long-term-memory/SKILL.md')).toBe(skill);

  const block = read('claude-config/claude-md-block.md');
  for (const rule of [
    'search_memories',
    'get_memory_index',
    '機密情報は保存しない',
    'MCP側',
    'クライアント固有',
    '確認不要',
    'subagent',
  ]) {
    expect(block).toContain(rule);
  }

  const hook = read('claude-config/hooks/ltm-init-reminder.sh');
  expect(hook).toContain('set -uo pipefail');
  expect(hook).toContain('ltm-read-');
  expect(hook).toContain('one client session');
  expect(hook).toContain('search_memories');
  expect(hook).toContain('get_memory');
  expect(hook).toContain('1 セッション 1 回');
  expect(hook).not.toContain('set -e');
  execFileSync('bash', ['-n', resolve(root, 'claude-config/hooks/ltm-init-reminder.sh')]);
});

test('設置手順はClaude CodeとCodexの冪等配置と自己検証を定義する', () => {
  const setup = read('docs/post-mcp-setup.md');
  for (const requirement of ['プロジェクト管理画面でプロジェクトを作成', 'owner', 'project_id']) {
    expect(setup).toContain(requirement);
  }
  for (const requirement of [
    '# Claude Code / Codex',
    'Codex CLI',
    '.agents/skills/long-term-memory/SKILL.md',
    'codex mcp add long-term-memory',
    'codex mcp login long-term-memory',
    '~/.codex/config.toml',
    'AGENTS.md',
    'AGENTS.override.md',
    '.codex/hooks.json',
    'UserPromptSubmit',
    'git rev-parse --show-toplevel',
    '/hooks',
    'hooks.jsonまたはinline configの妥当性',
    'RULES_FILEの各マーカー',
    'canonical UserPromptSubmit commandが正確に1個',
    'script hash',
    'inlineの`[hooks]`',
    'claude-config/claude-md-block.md',
    'CodexではClaude Codeの`settings.json`と`CLAUDE.md`を配置・編集しません。',
    'jq',
    'unchanged',
    '.bak-',
    'replace-markers',
    'replace-legacy',
    'append',
    '.ltm-config-version',
    'bash -n',
    '3 ターン',
    'Claude Code を再起動',
    'Codex CLI を再起動',
  ]) {
    expect(setup).toContain(requirement);
  }
  expect(setup).not.toContain('claude-config/install.sh');
  const codexSetup = setup.split('### Codexでskillを使う場合', 1)[0];
  expect(codexSetup).not.toContain('--bearer-token-env-var LTM_MCP_TOKEN');
  expect(setup).toContain('--bearer-token-env-var LTM_MCP_TOKEN');
  expect(setup).toContain('LTM_MAINTENANCE_TOKEN');
  expect(setup).toContain('--url "${MCP_PUBLIC_URL%/}/api/mcp"');
  expect(setup).toContain('list_projects');
  expect(setup).toContain('"project_id": "your-project-slug"');
  expect(setup).toContain('"project_id": "__shared__"');
  expect(setup).not.toContain('/api/mcp?project_id=');

  const jsonFence = setup.match(/### CodexのAGENTS\.mdとhookを設定する[\s\S]*?```json\n([\s\S]*?)\n```/);
  expect(jsonFence).not.toBeNull();
  const hookConfig = JSON.parse(jsonFence?.[1] ?? '') as {
    hooks?: {
      UserPromptSubmit?: Array<{
        hooks?: Array<{ type?: string; command?: string }>;
      }>;
    };
  };
  const commands = (hookConfig.hooks?.UserPromptSubmit ?? [])
    .flatMap((group) => group.hooks ?? [])
    .filter((hook) => hook.type === 'command')
    .map((hook) => hook.command);
  expect(commands).toEqual([
    'bash "$(git rev-parse --show-toplevel)/claude-config/hooks/ltm-init-reminder.sh"',
  ]);
  expect(setup).toContain('[[hooks.UserPromptSubmit]]');

  const embeds = setup.match(/<!-- ltm:embed src=/g) ?? [];
  expect(embeds).toHaveLength(3);
  expect(setup.match(/<!-- \/ltm:embed -->/g) ?? []).toHaveLength(3);

  const sync = read('scripts/sync-embedded-docs.mjs');
  expect(sync).toContain('--check');
  expect(sync).toContain('fence');
  expect(sync).toContain('0');
  execFileSync('node', [resolve(root, 'scripts/sync-embedded-docs.mjs'), '--check']);
});

test('curatorのlocal/Cloud Run設定は秘密を露出せず権限を絞る', () => {
  const wrapper = read('scripts/curator/run-curation.sh');
  for (const requirement of [
    'DRY_RUN_WAS_SET',
    'DRY_RUN_VALUE',
    'LTM_MODE',
    'pnpm exec tsx scripts/curator/run-dated-curation.ts',
    'pnpm exec tsx scripts/curator/run-maintenance.ts',
    'env -u LTM_MCP_TOKEN -u LTM_MAINTENANCE_TOKEN',
    'env -u LTM_AUTO_MAINTENANCE_TOKEN',
    'last-success',
  ]) {
    expect(wrapper).toContain(requirement);
  }
  expect(wrapper).not.toContain('LTM_SNAPSHOT');
  expect(wrapper).not.toContain('LTM_CURATOR_MCP_CONFIG');
  expect(wrapper).not.toContain('pkill');

  const env = read('scripts/curator/env.example');
  for (const name of ['LTM_MCP_TOKEN', 'LTM_MAINTENANCE_TOKEN', 'LTM_AUTO_MAINTENANCE_TOKEN']) {
    expect(env).toMatch(new RegExp('^' + name + '=\\s*$', 'm'));
  }

  const plist = read('launchd/com.user.ltm-shared-curator.plist');
  expect(plist).toContain('__LIBEXEC__/run-curation.sh');
  expect(plist).toContain('LTM_CURATOR_REPO_ROOT');
  expect(plist).toContain('<integer>10</integer>');
  expect(plist).toContain('<integer>0</integer>');
  expect(plist).not.toContain('Documents');

  const service = read('systemd/ltm-curator.service');
  expect(service).toContain('ExecStart=/bin/bash __LIBEXEC__/run-curation.sh');
  expect(service).toContain('LTM_CURATOR_REPO_ROOT=__REPO_ROOT__');
  const timer = read('systemd/ltm-curator.timer');
  expect(timer).toContain('OnCalendar=*-*-* 01:00:00 UTC');
  expect(timer).toContain('Persistent=true');

  const config = JSON.parse(read('docs/mcp-config.cloud-run.json')) as {
    mcpServers: { 'long-term-memory': { url: string; headers: Record<string, string> } };
  };
  expect(config.mcpServers['long-term-memory'].url).toBe('$' + '{MCP_PUBLIC_URL}/api/mcp');
  expect(config.mcpServers['long-term-memory'].headers.Authorization).toContain('$' + '{LTM_MCP_TOKEN}');
  expect(config.mcpServers['long-term-memory'].headers['X-LTM-Maintenance-Token']).toContain('$' + '{LTM_MAINTENANCE_TOKEN}');
  expect(config.mcpServers['long-term-memory'].headers).not.toHaveProperty('X-Vercel-Protection-Bypass');
  const localCurator = JSON.parse(read('scripts/curator/ltm-shared-curator.mcp.json')) as {
    mcpServers: { 'long-term-memory': { url: string } };
  };
  expect(localCurator.mcpServers['long-term-memory'].url).toBe('http://localhost:8787/api/mcp');
  expect(existsSync(resolve(root, 'scripts/curator/install.sh'))).toBe(true);

  expect(existsSync(resolve(root, '.github/workflows/curator.yml'))).toBe(false);
});

test('接続後setupは17-tool契約とクライアント側適用を案内する', () => {
  const setup = read('docs/post-mcp-setup.md');
  for (const requirement of [
    'setup_client_environment', '"client": "codex"', '"client": "claude-code"',
    'MCP add/loginが完了した後', '呼び出し側agentがローカル',
    'schema_version', 'config_version', 'assets', 'sha256',
    'プロジェクト管理画面(`/projects`)での手動操作', '通常client設定へ適用しません',
  ]) expect(setup).toContain(requirement);
  for (const file of ['docs/reproduction-spec.md', 'AGENTS.md']) {
    const doc = read(file);
    expect(doc).toContain('17');
    expect(doc).toContain('`list_projects`と`setup_client_environment`');
    expect(doc).toContain('15 tools');
  }
});

test('利用者向けの案内に、移行で変わる公開URLを固定で書かない', () => {
  for (const path of ['docs/post-mcp-setup.md', 'README.md', 'src/lib/mcp/setup-manifest.generated.ts']) {
    const text = read(path);
    expect(text, path).not.toContain('ltm.okakam.net');
    expect(text, path).toContain('https://<公開URL>');
    expect(text, path).toContain('公開URLは管理者に確認');
  }
});
