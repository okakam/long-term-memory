import { Link } from 'react-router';
import ReactMarkdown from 'react-markdown';

import { formatJst } from '@/lib/datetime';
import type { Memory } from '@/lib/memory/types';
import { isReservedProjectId, isValidSlug } from '@/lib/slug';

function memoryHref(slug: string, name: string): string {
  return '/p/' + encodeURIComponent(slug) + '/memories/' + encodeURIComponent(name);
}

function sourceHref(projectId: string, name: string): string | null {
  if (!isValidSlug(projectId) && !isReservedProjectId(projectId)) return null;
  return memoryHref(projectId, name);
}

export function MemoryDetailView({ slug, memory, replacement }: { slug: string; memory: Memory; replacement?: string }) {
  const shared = slug === '__shared__';

  return (
    <main>
      <p className="crumbs"><Link to={'/p/' + encodeURIComponent(slug) + '/memories'}>{slug} / memories</Link></p>
      <article className="card">
        <p><span className={'type-badge type-' + memory.type}>{memory.type}</span>{shared ? <span className="tag">shared</span> : null}</p>
        <h1>{memory.name}</h1>
        <p>{memory.description}</p>
        {replacement ? <p className="superseded-badge">置き換え済み: <Link to={memoryHref(slug, replacement)}>{replacement}</Link></p> : null}
        <p>{memory.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</p>
        {memory.links.length > 0 ? <p>Links: {memory.links.map((link) => <Link to={memoryHref(slug, link)} key={link}>{link} </Link>)}</p> : null}
        {memory.entities.length > 0 ? <section><h2>Entities</h2><ul>{memory.entities.map((entity) => <li key={entity.name}>{entity.name}{entity.aliases.length > 0 ? <span title={entity.aliases.join(', ')}>（aliases: {entity.aliases.join(', ')}）</span> : null}</li>)}</ul></section> : null}
        {memory.triples.length > 0 ? <section><h2>Triples</h2><ul>{memory.triples.map((triple, index) => <li key={index}>{triple[0]} — {triple[1]} — {triple[2]}</li>)}</ul></section> : null}
        {memory.source_refs && memory.source_refs.length > 0 ? <section><h2>Sources</h2><ul>{memory.source_refs.map((source, index) => {
          const href = sourceHref(source.project_id, source.memory);
          return <li key={index}>{href ? <Link to={href}>{source.project_id}/{source.memory}</Link> : source.project_id + '/' + source.memory}</li>;
        })}</ul></section> : null}
        {memory.supersedes.length > 0 ? <p>Supersedes: {memory.supersedes.map((old) => <Link to={memoryHref(slug, old)} key={old}>{old} </Link>)}</p> : null}
        <dl><dt>ID</dt><dd>{memory.id}</dd><dt>Created</dt><dd>{formatJst(memory.created_at)}</dd><dt>Updated</dt><dd>{formatJst(memory.updated_at)}</dd></dl>
        {!shared ? <p><Link to={memoryHref(slug, memory.name) + '/edit'}>Edit</Link></p> : null}
      </article>
      <article className="card"><ReactMarkdown>{memory.body}</ReactMarkdown></article>
    </main>
  );
}
