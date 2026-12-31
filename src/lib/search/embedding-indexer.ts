import { parseMemoryString } from '@/lib/markdown/frontmatter';
import { computeHash } from '@/lib/markdown/hash';
import type { IndexStore } from '@/lib/storage/contracts';

import { EmbeddingError, embeddingInput, type Embedder, type EmbeddingFailure } from './embedder';
import {
  deleteStaleEmbeddings,
  listPendingEmbeddings,
  refreshContentHash,
  saveEmbedding,
  type PendingEmbedding,
} from './embedding-store';

const NEXT_BATCH_MS = 5_000;
const EMBED_TIMEOUT_MS = 30_000;
const BATCH_ITEMS = 8;
const BATCH_CHARS = 24_000;
/** 1回に、hashの直しだけで済むかを確かめる件数(本文を1件ずつ読む)。 */
const REFRESH_ITEMS = 40;
/** 本文の読み取りがこの回数失敗したら、保存先の障害とみなして、その回の読み取りをやめる。 */
const MAX_READ_FAILURES = 3;
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;
const SKIP_MS = 24 * 60 * 60_000;

/** 失敗の記録。alarmの予約時刻とは別に保存し、書き込みで予約が早まっても待ち時間を守る。 */
export interface EmbeddingState {
  /** 続けて全体が失敗した回数。 */
  failures: number;
  /** この時刻(ms)までは変換しない。 */
  retryAt: number;
  /** 変換できない記憶。内容かmodelが変わるか、`until`を過ぎるまで飛ばす。 */
  skipped: Record<string, { contentHash: string; model: string; until: number }>;
}

export interface EmbeddingIndexerDeps {
  store: IndexStore;
  /** 記憶fileの本文を読む。fileがなければnull、一時的な障害では例外にする。 */
  read(key: string): Promise<string | null>;
  loadState(): Promise<EmbeddingState | undefined>;
  saveState(state: EmbeddingState): Promise<void>;
  /** nullなら意味検索は無効で、古い行を消すだけにする。 */
  embedder: Embedder | null;
  now(): number;
  /** 記憶名・本文・project ID・サービスのエラー文を渡さない。 */
  log(entry: { stage: 'read' | 'embed'; error: string; count: number }): void;
}

/** 1回の処理で読めなかった記憶。 */
interface ReadProblems {
  /** fileがないか、壊れている。内容が変わるまで直らないので飛ばす。 */
  unreadable: PendingEmbedding[];
  /** 一時的な障害で読めなかった件数。飛ばさずに、待ってからやり直す。 */
  failed: number;
}

interface PreparedInput extends PendingEmbedding {
  text: string;
  textHash: string;
}

/** 足りないベクトルを少しずつ作る。時刻の予約は呼び出し側(`ProjectStore`のalarm)が行う。 */
export class EmbeddingIndexer {
  constructor(private readonly deps: EmbeddingIndexerDeps) {}

  /** 1回分を処理し、次に動かす時刻(ms)を返す。することがなければnull。 */
  async run(projectId: string): Promise<number | null> {
    const { store, embedder } = this.deps;
    await deleteStaleEmbeddings(store);
    if (!embedder) return null;

    const state = await this.state();
    const candidates = this.dropFinishedSkips(state, await listPendingEmbeddings(store, projectId, embedder.model), embedder.model);
    const problems: ReadProblems = { unreadable: [], failed: 0 };

    const batch: PreparedInput[] = [];
    for (const item of candidates.filter(({ inputHash }) => inputHash !== null).slice(0, REFRESH_ITEMS)) {
      if (problems.failed >= MAX_READ_FAILURES) break;
      const input = await this.prepare(item, problems);
      if (!input) continue;
      if (input.textHash === item.inputHash) {
        await refreshContentHash(store, { memoryId: item.id, model: embedder.model, inputHash: input.textHash, contentHash: item.contentHash });
      } else {
        addWithinLimits(batch, input);
      }
    }
    if (this.deps.now() >= state.retryAt) {
      for (const item of candidates.filter(({ inputHash }) => inputHash === null)) {
        if (batch.length >= BATCH_ITEMS || problems.failed >= MAX_READ_FAILURES) break;
        const input = await this.prepare(item, problems);
        if (input && !addWithinLimits(batch, input)) break;
      }
      if (batch.length > 0) await this.embedBatch(embedder, batch, state);
    }
    if (problems.unreadable.length > 0) {
      this.deps.log({ stage: 'read', error: 'unreadable', count: problems.unreadable.length });
      this.skip(state, problems.unreadable, embedder.model);
    }
    if (problems.failed > 0) {
      this.deps.log({ stage: 'read', error: 'failed', count: problems.failed });
      // 既に待ち時間中なら延ばさない。
      if (this.deps.now() >= state.retryAt) this.backOff(state);
    }
    await this.deps.saveState(state);

    const pending = await listPendingEmbeddings(store, projectId, embedder.model);
    if (this.dropFinishedSkips(state, pending, embedder.model).length > 0) return Math.max(this.deps.now() + NEXT_BATCH_MS, state.retryAt);
    const waits = Object.values(state.skipped).map(({ until }) => until);
    return waits.length === 0 ? null : Math.min(...waits);
  }

  /** 今すぐ変換できる記憶があるか。検索のたびにalarmを動かさないための確認。 */
  async hasWork(projectId: string): Promise<boolean> {
    const { store, embedder } = this.deps;
    if (!embedder) return false;
    const state = await this.state();
    if (this.deps.now() < state.retryAt) return false;
    return this.dropFinishedSkips(state, await listPendingEmbeddings(store, projectId, embedder.model), embedder.model).length > 0;
  }

  private async state(): Promise<EmbeddingState> {
    return await this.deps.loadState() ?? { failures: 0, retryAt: 0, skipped: {} };
  }

  /** 期限切れ・内容の変化・削除で要らなくなった`skipped`を除き、飛ばさない記憶を返す。 */
  private dropFinishedSkips(state: EmbeddingState, pending: PendingEmbedding[], model: string): PendingEmbedding[] {
    const now = this.deps.now();
    const skipped = pending.filter((item) => {
      const entry = Object.hasOwn(state.skipped, item.id) ? state.skipped[item.id] : undefined;
      return entry !== undefined && entry.contentHash === item.contentHash && entry.model === model && now < entry.until;
    });
    state.skipped = Object.fromEntries(skipped.map((item) => [item.id, state.skipped[item.id]!]));
    return pending.filter((item) => !Object.hasOwn(state.skipped, item.id));
  }

  private skip(state: EmbeddingState, items: PendingEmbedding[], model: string): void {
    for (const item of items) state.skipped[item.id] = { contentHash: item.contentHash, model, until: this.deps.now() + SKIP_MS };
  }

  /** 失敗の回数に応じて、1分から倍に、最長1時間まで待つ。 */
  private backOff(state: EmbeddingState): void {
    state.failures += 1;
    state.retryAt = this.deps.now() + Math.min(FIRST_RETRY_MS * 2 ** (state.failures - 1), MAX_RETRY_MS);
  }

  private async prepare(item: PendingEmbedding, problems: ReadProblems): Promise<PreparedInput | null> {
    let raw: string | null;
    try {
      raw = await this.deps.read(item.contentKey);
    } catch {
      problems.failed += 1;
      return null;
    }
    try {
      if (raw !== null && computeHash(raw) === item.contentHash) {
        const text = embeddingInput(parseMemoryString(raw));
        return { ...item, text, textHash: computeHash(text) };
      }
    } catch {
      // 解析できない記憶も、壊れた記憶と同じく飛ばす。
    }
    problems.unreadable.push(item);
    return null;
  }

  private async embedBatch(embedder: Embedder, batch: PreparedInput[], state: EmbeddingState): Promise<void> {
    let failure = await this.tryEmbed(embedder, batch);
    if (batch.length > 1 && isPerInput(failure)) {
      // どれが原因か分からないので、1件ずつやり直す。1件も成功しなければ、記憶ではなくサービスの問題とみなす。
      const rejected: PreparedInput[] = [];
      let succeeded = 0;
      for (const item of batch) {
        const result = await this.tryEmbed(embedder, [item]);
        if (result !== null && !isPerInput(result)) {
          failure = result;
          break;
        }
        if (result === null) succeeded += 1;
        else rejected.push(item);
      }
      if (succeeded > 0) {
        this.skip(state, rejected, embedder.model);
        if (isPerInput(failure)) failure = null;
      }
    } else if (isPerInput(failure)) {
      this.skip(state, batch, embedder.model);
      return;
    }
    if (failure !== null) return this.backOff(state);
    state.failures = 0;
    state.retryAt = 0;
  }

  private async tryEmbed(embedder: Embedder, items: PreparedInput[]): Promise<EmbeddingFailure | null> {
    let vectors: Float32Array[];
    try {
      vectors = await embedder.embed(items.map(({ text }) => text), { timeoutMs: EMBED_TIMEOUT_MS });
    } catch (error) {
      const reason = error instanceof EmbeddingError ? error.reason : 'service';
      this.deps.log({ stage: 'embed', error: reason, count: items.length });
      return reason;
    }
    for (const [index, item] of items.entries()) {
      await saveEmbedding(this.deps.store, {
        memoryId: item.id, model: embedder.model, contentHash: item.contentHash, inputHash: item.textHash, vector: vectors[index]!,
      });
    }
    return null;
  }
}

function isPerInput(failure: EmbeddingFailure | null): boolean {
  return failure === 'input' || failure === 'response';
}

/** 件数と文字数の上限に収まれば足す。1件目は長さにかかわらず足す。 */
function addWithinLimits(batch: PreparedInput[], input: PreparedInput): boolean {
  const chars = batch.reduce((sum, { text }) => sum + text.length, input.text.length);
  if (batch.length > 0 && (batch.length >= BATCH_ITEMS || chars > BATCH_CHARS)) return false;
  batch.push(input);
  return true;
}
