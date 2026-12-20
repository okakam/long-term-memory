// テストで使う`cloudflare:workers`の`env`/`exports`の型。
import type { Env as WorkerEnv } from '../src/env';

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      /** vitest.config.tsで`readD1Migrations`が読んだmigration。テスト専用。 */
      TEST_MIGRATIONS: import('cloudflare:test').D1Migration[];
    }
    interface GlobalProps {
      mainModule: typeof import('../src/index');
    }
  }
}
