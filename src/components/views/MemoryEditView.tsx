import Link from 'next/link';

import MemoryEditor from '@/components/MemoryEditor';
import type { Memory } from '@/lib/memory/types';

export function MemoryEditView({ slug, name, memory }: { slug: string; name: string; memory: Memory }) {
  return <main><p><Link href={'/p/' + encodeURIComponent(slug) + '/memories/' + encodeURIComponent(name)}>{name}</Link> / edit</p><h1>Edit memory</h1><MemoryEditor memory={memory} projectId={slug} /></main>;
}
