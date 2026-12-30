// Workerの取り込みAPI(`cloudflare/src/routes/migration.ts`)の呼び出し。
import type { MigrationDocument, MigrationObject } from '@/lib/migration/format';

import { MigrationError } from './transform';

const ATTEMPTS = 3;
const TIMEOUT_MS = 60_000;

export interface IndexCounts {
  documents: number;
  indexed: number;
}

export class MigrationClient {
  private readonly origin: string;
  private readonly fetcher: typeof fetch;
  private readonly retryDelayMs: number;
  /** 失敗した試行の回数(理由code別)。やり直して成功した分も残す。無料枠のCPU超過(Error 1102)は503で返る。 */
  readonly failures: Record<string, number> = {};

  constructor(url: string, private readonly token: string | undefined, options: { fetch?: typeof fetch; retryDelayMs?: number } = {}) {
    const parsed = URL.canParse(url) ? new URL(url) : null;
    const loopback = parsed !== null && ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if (!parsed || parsed.origin !== url.replace(/\/$/, '') || (parsed.protocol !== 'https:' && !loopback)) throw new MigrationError('invalid_url');
    if (!token || token.length < 32) throw new MigrationError('LTM_MIGRATION_TOKEN_required');
    this.origin = parsed.origin;
    this.fetcher = options.fetch ?? fetch;
    this.retryDelayMs = options.retryDelayMs ?? 1_000;
  }

  async putObjects(objects: MigrationObject[]): Promise<void> {
    await this.call('POST', '/objects', { objects });
  }

  async putDocuments(projectId: string, documents: MigrationDocument[]): Promise<void> {
    await this.call('POST', `/projects/${encodeURIComponent(projectId)}/documents`, { documents });
  }

  reindex(projectId: string): Promise<IndexCounts> {
    return this.call('POST', `/projects/${encodeURIComponent(projectId)}/reindex`);
  }

  indexCounts(projectId: string): Promise<IndexCounts> {
    return this.call('GET', `/projects/${encodeURIComponent(projectId)}/index`);
  }

  async listObjects(): Promise<Map<string, string>> {
    const objects = new Map<string, string>();
    let cursor: string | null = null;
    do {
      const page: { objects: Array<{ key: string; sha256: string | null }>; cursor: string | null } =
        await this.call('GET', `/objects${cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`}`);
      for (const { key, sha256 } of page.objects) objects.set(key, sha256 ?? '');
      cursor = page.cursor;
    } while (cursor !== null);
    return objects;
  }

  async listDocuments(projectId: string): Promise<MigrationDocument[]> {
    const documents: MigrationDocument[] = [];
    let after: string | null = null;
    do {
      const page: { documents: MigrationDocument[]; next: string | null } =
        await this.call('GET', `/projects/${encodeURIComponent(projectId)}/documents${after === null ? '' : `?after=${encodeURIComponent(after)}`}`);
      documents.push(...page.documents);
      after = page.next;
    } while (after !== null);
    return documents;
  }

  /** どのAPIも同じ内容を送り直してよいので、通信の失敗と5xxはやり直す。4xxは直らないのですぐ止める。 */
  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let code = 'network_error';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
      if (attempt > 1) await new Promise((resolve) => { setTimeout(resolve, this.retryDelayMs * (attempt - 1)); });
      let response: Response;
      try {
        response = await this.fetcher(`${this.origin}/api/migration${path}`, {
          method,
          redirect: 'error', // tokenを別のhostへ送らない。
          headers: { authorization: `Bearer ${this.token}`, origin: this.origin, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (response.ok) return await response.json() as T;
      } catch {
        code = this.countFailure('network_error');
        continue;
      }
      code = this.countFailure(`http_${response.status}`);
      if (response.status < 500) break;
    }
    throw new MigrationError(code);
  }

  private countFailure(code: string): string {
    this.failures[code] = (this.failures[code] ?? 0) + 1;
    return code;
  }
}
