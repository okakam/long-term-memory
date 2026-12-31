import { Link } from 'react-router';

import MemoryEditor from '../MemoryEditor';
import type { Memory } from '@/lib/memory/types';

export function MemoryEditView({ slug, name, memory }: { slug: string; name: string; memory: Memory }) {
  return <main><p className="crumbs"><Link to={'/p/' + encodeURIComponent(slug) + '/memories/' + encodeURIComponent(name)}>{name}</Link> / edit</p><h1>Edit memory</h1><MemoryEditor memory={memory} projectId={slug} /></main>;
}
