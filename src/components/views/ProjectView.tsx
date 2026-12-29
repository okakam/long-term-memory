import Link from 'next/link';

import { MEMORY_TYPES, type MemoryType } from '@/lib/memory/types';

export function ProjectView({ slug, counts }: { slug: string; counts: Record<MemoryType, number> }) {
  const items = MEMORY_TYPES.map((type) => ({ type, count: counts[type] }));
  const total = items.reduce((sum, item) => sum + item.count, 0);
  return (
    <main>
      <p><Link href="/">Projects</Link> / {slug}</p>
      <h1>{slug}{slug === '__shared__' ? <span className="tag">shared</span> : null}</h1>
      <p>{total} memories</p>
      <ul>{items.map((item) => <li key={item.type}><Link href={'/p/' + encodeURIComponent(slug) + '/memories?type=' + item.type}>{item.type}</Link>: {item.count}</li>)}</ul>
      <p><Link href={'/p/' + encodeURIComponent(slug) + '/memories'}>Browse memories</Link> · <Link href={'/p/' + encodeURIComponent(slug) + '/graph'}>Knowledge graph</Link></p>
    </main>
  );
}
