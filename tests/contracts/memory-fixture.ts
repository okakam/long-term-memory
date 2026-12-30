// 契約testで使う`CloudMemoryService`の組み立て。ルート(Node)とworkerdの両方で読む。
import { CloudMemoryService } from '@/lib/memory/cloud-service';
import { KeyedMutex } from '@/lib/memory/mutex';
import type { Memory } from '@/lib/memory/types';
import { FirestoreMetadataStore } from '@/lib/storage/firestore-metadata';

import type { CloudMemoryServiceDeps } from './cloud-memory-service.contract';
import { FakeMarkdownStore } from './fakes';

/** 指定したprojectを作り、本番と同じserviceを返す。 */
export async function openMemoryService(deps: CloudMemoryServiceDeps, projects: string[] = ['project']) {
  const index = await deps.newIndex();
  const markdown = new FakeMarkdownStore();
  const metadata = new FirestoreMetadataStore(deps.newGateway());
  for (const project of projects) await metadata.createProject(project, 'owner');
  const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
  return { service, index, markdown, metadata };
}

/** 記憶の現在のcontent hash。 */
export async function hashOf(service: CloudMemoryService, memory: Pick<Memory, 'id'>, projectId = 'project'): Promise<string> {
  return (await service.getMaintenanceMemory(projectId, memory.id))!.content_hash;
}
