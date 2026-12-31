import { assertProjectId } from '@/lib/slug';
import type { MarkdownStore, MarkdownWriteOptions, StoredObject } from '@/lib/storage/contracts';
import { validateRelativePath } from '@/lib/storage/object-key';

export interface R2MarkdownStoreOptions {
  /** 指定すると、`<projectId>/`の外のkeyを拒否する(ProjectStore DOは自分のprojectだけを扱う)。 */
  projectId?: string;
}

function notFound(key: string): Error {
  return new Error(`r2 object not found: ${key}`);
}

function stored(object: R2Object, sha256?: string): StoredObject {
  return {
    key: object.key,
    size: object.size,
    updatedAt: object.uploaded,
    etag: object.etag,
    sha256: sha256 ?? object.customMetadata?.['content-sha256'] ?? undefined,
  };
}

/**
 * R2のMarkdown本文store(設計書5.5)。keyは`<project_id>/memories/<name>/<sha256>.md`。
 * 条件付き書き込みの挙動(2026-12-20にworkerdで確認):
 * - `onlyIf`に`If-None-Match: *`を渡すと、既存keyへのputは`null`を返す(上書きしない)。
 * - `onlyIf.etagMatches`の不一致も`null`を返す。
 * - `sha256`が本文と一致しなければputは例外になる。
 */
export class R2MarkdownStore implements MarkdownStore {
  private readonly scope: string;

  constructor(private readonly bucket: R2Bucket, options: R2MarkdownStoreOptions = {}) {
    this.scope = options.projectId === undefined ? '' : `${assertProjectId(options.projectId)}/`;
  }

  private assertKey(key: string, allowEmpty = false): string {
    validateRelativePath(key, allowEmpty);
    if (!key.startsWith(this.scope)) throw new Error(`R2 key is outside configured scope: ${key}`);
    return key;
  }

  async read(key: string): Promise<string> {
    const text = await this.readIfExists(key);
    if (text === null) throw notFound(key);
    return text;
  }

  /** 本文がなければnull。R2の一時的な障害は例外のままにし、呼び出し側が区別できるようにする。 */
  async readIfExists(key: string): Promise<string | null> {
    const object = await this.bucket.get(this.assertKey(key));
    return object ? object.text() : null;
  }

  async write(key: string, text: string, options: MarkdownWriteOptions = {}): Promise<StoredObject> {
    const safeKey = this.assertKey(key);
    const onlyIf: R2Conditional | Headers | undefined = options.overwrite
      ? undefined
      : options.ifMatch !== undefined
        ? { etagMatches: options.ifMatch }
        : new Headers({ 'If-None-Match': '*' });
    const object = await this.bucket.put(safeKey, text, {
      onlyIf,
      httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
      ...(options.contentHash
        ? { sha256: options.contentHash, customMetadata: { 'content-sha256': options.contentHash } }
        : {}),
    });
    if (!object) throw new Error(`r2 precondition failed: ${safeKey}`);
    return stored(object, options.contentHash);
  }

  async head(key: string): Promise<StoredObject> {
    const safeKey = this.assertKey(key);
    const object = await this.bucket.head(safeKey);
    if (!object) throw notFound(safeKey);
    return stored(object);
  }

  async remove(key: string): Promise<void> {
    await this.bucket.delete(this.assertKey(key));
  }

  async list(prefix: string): Promise<StoredObject[]> {
    const requested = prefix.length === 0 ? this.scope : this.assertKey(prefix, true);
    const objects: StoredObject[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix: requested, cursor, include: ['customMetadata'] });
      for (const object of page.objects) objects.push(stored(object));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return objects.sort((left, right) => left.key.localeCompare(right.key));
  }
}
