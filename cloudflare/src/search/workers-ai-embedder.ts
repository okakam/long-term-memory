import { EMBEDDING_MODEL, EMBEDDING_MODEL_ID, EmbeddingError, type Embedder, type EmbeddingFailure } from '@/lib/search/embedder';
import { normalize } from '@/lib/search/vector';

import type { Env } from '../env';

const DIMENSIONS = 1024;

/**
 * Workers AIのエラーcode(https://developers.cloudflare.com/workers-ai/platform/errors/)。
 * ここにないcodeは入力が原因とみなす。例外のmessageは`<code>: <説明>`で始まる。
 */
const FAILURE_BY_CODE = new Map<string, EmbeddingFailure>([
  ['3036', 'limit'],
  ['3040', 'capacity'],
  ['3007', 'timeout'],
  ['3008', 'timeout'],
  ...['5007', '3039', '5018', '5016', '3023', '3041', '5035', '5019', '5005', '3042', '5028']
    .map((code): [string, EmbeddingFailure] => [code, 'service']),
]);

function classify(error: unknown): EmbeddingFailure {
  const code = /^(\d{4})\b/.exec(error instanceof Error ? error.message : '')?.[1];
  return code === undefined ? 'service' : FAILURE_BY_CODE.get(code) ?? 'input';
}

/** Workers AIの多言語Embedding。失敗は理由だけを持つ`EmbeddingError`にする。 */
export class WorkersAiEmbedder implements Embedder {
  readonly model = EMBEDDING_MODEL_ID;

  constructor(private readonly ai: Pick<Ai, 'run'>) {}

  async embed(texts: string[], { timeoutMs }: { timeoutMs: number }): Promise<Float32Array[]> {
    const response = await this.run(texts, timeoutMs);
    const data = (response as { data?: unknown } | null)?.data;
    if (!Array.isArray(data) || data.length !== texts.length) throw new EmbeddingError('response');
    return data.map(toVector);
  }

  private async run(texts: string[], timeoutMs: number): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new EmbeddingError('timeout')), timeoutMs);
    });
    // 時間切れの後に届いた失敗も、ここで`EmbeddingError`にして`race`が受け取る(未処理にならない)。
    const call = async () => {
      try {
        return await this.ai.run(EMBEDDING_MODEL, { text: texts });
      } catch (error) {
        throw new EmbeddingError(classify(error));
      }
    };
    try {
      return await Promise.race([call(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

function toVector(values: unknown): Float32Array {
  if (!Array.isArray(values) || values.length !== DIMENSIONS) throw new EmbeddingError('response');
  const vector = normalize(values as number[]);
  if (!vector) throw new EmbeddingError('response');
  return vector;
}

/** `AI` bindingがなければ、意味検索は無効である。 */
export function createEmbedder(env: Pick<Env, 'AI'>): Embedder | null {
  return env.AI ? new WorkersAiEmbedder(env.AI) : null;
}
