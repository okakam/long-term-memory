import { AuthStore } from '@/lib/auth/sql-store';

import type { D1Sql } from './d1-sql';

/** D1のAuthStore。transactionを使うmethodをbatchと`UPDATE … RETURNING`に置き換える。 */
export class D1AuthStore extends AuthStore {
  constructor(private readonly d1: D1Sql) {
    super(d1);
  }

  override async createProject(projectId: string, ownerUserId: string, now = new Date().toISOString()): Promise<void> {
    await this.d1.batch([
      {
        sql: 'INSERT INTO projects (project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?)',
        args: [projectId, ownerUserId, now, now],
      },
      { sql: 'INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)', args: [projectId, ownerUserId, 'owner'] },
    ]);
  }

  override async revokeToken(userId: string, id: string, timestamp = new Date().toISOString()): Promise<boolean> {
    const rows = await this.d1.query<{ id: string }>(
      'UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? RETURNING id',
      [timestamp, id, userId],
    );
    return rows.length > 0;
  }
}
