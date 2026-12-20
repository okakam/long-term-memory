import { LocalCurationStore } from '@/lib/curation/local-store';

import { defineCurationServiceContract } from '../../contracts/curation-service.contract';

defineCurationServiceContract('LocalCurationStore', async (fn) => {
  const store = new LocalCurationStore(':memory:');
  try {
    await fn(store);
  } finally {
    store.close();
  }
});
