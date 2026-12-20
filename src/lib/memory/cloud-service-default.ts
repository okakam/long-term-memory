import { CloudMemoryService } from '@/lib/memory/cloud-service';
import { KeyedMutex } from '@/lib/memory/mutex';
import { FirestoreCurationStore } from '@/lib/curation/firestore-store';
import { createMarkdownStore } from '@/lib/storage/factory';
import { createFirestoreGateway, createFirestoreMetadataStore } from '@/lib/storage/firestore-admin';
import { gcsStoragePrefix } from '@/lib/storage/object-key';
import { openEphemeralIndex } from '@/lib/storage/sqlite-index';

/** Cloud Run用の既定構成(GCS本文 + Firestore metadata + /tmpのSQLite cache)。Workersからは読まない。 */
export function openDefaultCloudMemoryService(): CloudMemoryService {
  return new CloudMemoryService(
    Promise.resolve(openEphemeralIndex()),
    createMarkdownStore({ mode: 'cloud' }),
    createFirestoreMetadataStore(),
    new KeyedMutex(),
    gcsStoragePrefix(),
    true,
    new FirestoreCurationStore(createFirestoreGateway()),
  );
}
