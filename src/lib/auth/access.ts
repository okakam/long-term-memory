import { assertProjectAccess as assertProjectAccessWith, type ProjectAction } from './access-core';
import { getAuthStore, type AuthStoreLike } from './store';

export { AuthorizationError, CsrfError, assertSameOrigin, type ProjectAction } from './access-core';

/** Cloud Run用。storeを省略したときは、membershipを確認する時点で既定のAuthStoreを開く。 */
export async function assertProjectAccess(
  principal: { userId: string },
  projectId: string,
  action: ProjectAction,
  store?: AuthStoreLike,
): Promise<void> {
  return assertProjectAccessWith(principal, projectId, action, store ?? {
    getMembership: async (id, userId) => (await getAuthStore()).getMembership(id, userId),
  });
}
