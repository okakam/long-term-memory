import { Link } from 'react-router';

import { DeleteMemoryButton } from '../DeleteMemoryButton';
import { formatJst } from '@/lib/datetime';
import { MEMORY_TYPES, type MemorySummary, type MemoryType } from '@/lib/memory/types';

function memoryHref(slug: string, name: string): string {
  return '/p/' + encodeURIComponent(slug) + '/memories/' + encodeURIComponent(name);
}

interface MemoriesViewProps {
  slug: string;
  type?: MemoryType;
  tag: string;
  memories: MemorySummary[];
  /** 置き換え済みの記憶の名前から、置き換え先の名前を引く。 */
  supersededBy: Record<string, string>;
}

export function MemoriesView({ slug, type, tag, memories, supersededBy }: MemoriesViewProps) {
  const shared = slug === '__shared__';

  return (
    <main>
      <p className="crumbs"><Link to={'/p/' + encodeURIComponent(slug)}>{slug}</Link> / memories</p>
      <h1>Memories</h1>
      <form method="get" className="actions">
        <select name="type" defaultValue={type ?? ''}><option value="">All types</option>{MEMORY_TYPES.map((item) => <option key={item} value={item}>{item}</option>)}</select>
        <input name="tag" defaultValue={tag} placeholder="tag (optional)" />
        <button type="submit">Filter</button>
      </form>
      {memories.length === 0 ? <p>No memories yet.</p> : (
        <div className="table-scroll"><table>
          <thead><tr><th>Name</th><th>Type</th><th>Description</th><th>Tags</th><th>Updated (JST)</th><th>Actions</th></tr></thead>
          <tbody>{memories.map((memory) => {
            // `constructor`も有効な記憶名なので、自身のkeyだけを引く。
            const replacement = Object.hasOwn(supersededBy, memory.name) ? supersededBy[memory.name] : undefined;
            return (
              <tr key={memory.id}>
                <td><Link to={memoryHref(slug, memory.name)}>{memory.name}</Link>{replacement ? <span className="superseded-badge">置き換え済み → <Link to={memoryHref(slug, replacement)}>{replacement}</Link></span> : null}</td>
                <td><span className={'type-badge type-' + memory.type}>{memory.type}</span></td>
                <td>{memory.description}<div className="muted">{memory.body_chars} chars to read</div></td>
                <td>{memory.tags.map((tagName) => <span className="tag" key={tagName}>{tagName}</span>)}</td>
                <td>{formatJst(memory.updated_at)}</td>
                <td>{shared ? null : <DeleteMemoryButton projectId={slug} memoryName={memory.name} />}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
    </main>
  );
}
