import Link from 'next/link';

import { KgGraph } from '@/components/KgGraph';
import type { KgGraphData } from '@/lib/graph/builder';

export function GraphView({ slug, data }: { slug: string; data: KgGraphData }) {
  return (
    <main>
      <p><Link href={'/p/' + encodeURIComponent(slug)}>{slug}</Link> / graph</p>
      <h1>Knowledge graph</h1>
      <p>memories: {data.memories.length} / entities: {data.entities.length} / edges: {data.edges.length}</p>
      <KgGraph data={data} projectId={slug} />
    </main>
  );
}
