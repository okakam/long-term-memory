// テストで使う`cloudflare:workers`の`env`/`exports`の型。
import type { Env as WorkerEnv } from '../src/env';

declare global {
  namespace Cloudflare {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface Env extends WorkerEnv {}
    interface GlobalProps {
      mainModule: typeof import('../src/index');
    }
  }
}
