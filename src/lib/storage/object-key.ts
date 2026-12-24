import { assertMemoryName, assertProjectId } from '@/lib/slug';

// Markdown本文のobject keyの規則。GCS(Cloud Run)とR2(Workers)で共有する。

export function validateRelativePath(value: string, allowEmpty = false): void {
  if ((!allowEmpty && value.length === 0) || value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    throw new Error(`unsafe object key: ${value}`);
  }
  if (value.split('/').filter(Boolean).some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`unsafe object key: ${value}`);
  }
}

/** 前後の`/`を除いたprefix。`allowEmpty`が`true`なら空文字(bucket直下)を許す。 */
export function normalizePrefix(prefix: string, allowEmpty = false): string {
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  validateRelativePath(normalized, allowEmpty);
  return normalized;
}

export function gcsStoragePrefix(): string {
  return normalizePrefix(process.env.LTM_GCS_PREFIX ?? 'projects');
}

/** `<prefix>/<project>/memories/[<name>/]`。prefixが空なら`<project>/memories/…`(R2の形式)。 */
export function memoryPrefix(prefix: string, projectId: string, name?: string): string {
  const project = assertProjectId(projectId);
  const normalized = normalizePrefix(prefix, true);
  const base = `${normalized === '' ? '' : `${normalized}/`}${project}/memories/`;
  return name === undefined ? base : `${base}${assertMemoryName(name)}/`;
}

export function memoryObjectKey(prefix: string, projectId: string, name: string, contentHash: string): string {
  if (!/^[a-f0-9]{64}$/.test(contentHash)) throw new Error(`invalid content hash: ${contentHash}`);
  return `${memoryPrefix(prefix, projectId, name)}${contentHash}.md`;
}

/**
 * 棚卸しのrevision本文: `<prefix>/<project>/maintenance/revisions/<memoryHash>/<revisionId>-<contentHash>.md`。
 * prefixが空なら`<project>/maintenance/…`(R2の形式。`memoryPrefix`と同じく先頭に`/`を付けない)。
 */
export function revisionObjectKey(prefix: string, projectId: string, memoryHash: string, revisionId: string, contentHash: string): string {
  const project = assertProjectId(projectId);
  const normalized = normalizePrefix(prefix, true);
  const key = `${normalized === '' ? '' : `${normalized}/`}${project}/maintenance/revisions/${memoryHash}/${revisionId}-${contentHash}.md`;
  validateRelativePath(key);
  return key;
}
