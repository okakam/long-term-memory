import { Link } from 'react-router';

import { KgGraph } from '../KgGraph';
import type { KgGraphData } from '@/lib/graph/builder';

export function GraphView({ slug, data }: { slug: string; data: KgGraphData }) {
  return (
    <main>
      <p className="crumbs"><Link to={'/p/' + encodeURIComponent(slug)}>{slug}</Link> / graph</p>
      <h1>Knowledge graph</h1>
      <p>memories: {data.memories.length} / entities: {data.entities.length} / edges: {data.edges.length}</p>
      <KgGraph data={data} projectId={slug} />
    </main>
  );
}
