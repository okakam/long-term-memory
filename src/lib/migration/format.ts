// Cloudflareへのデータ移行(Phase 5)で、ローカルのscriptとWorkerの取り込みAPIが共有する形式。

/** Firestoreと同じpathの文書。Durable Objectの`ltm_documents`へそのまま入れる。 */
export interface MigrationDocument {
  path: string;
  data: Record<string, unknown>;
}

/** R2へ入れる本文。`key`はprefixのない`<project>/…`、`sha256`は`text`のhash(hex)。 */
export interface MigrationObject {
  key: string;
  sha256: string;
  text: string;
}

// 1 requestのCPU時間とsubrequest数をWorkers Free planの範囲に収めるための上限。
export const MAX_DOCUMENTS_PER_PAGE = 50;
export const MAX_OBJECTS_PER_PAGE = 10;
