import { Link } from 'react-router';

import type { SearchViewResponse } from '@/lib/http/view-types';

export function SearchView({ query, results }: { query: string; results: SearchViewResponse['results'] }) {
  return (
    <main>
      <h1>Search memories</h1>
      <form method="get" action="/search" className="actions">
        <label htmlFor="q">Query</label>
        <input id="q" name="q" defaultValue={query} placeholder="topic" />
        <button type="submit">Search</button>
      </form>
      {!query ? <p>Enter a query to search every accessible project.</p> : results.length === 0 ? <p>No memories found.</p> : (
        <div className="table-scroll"><table>
          <thead><tr><th>Project</th><th>Name</th><th>Type</th><th>Description</th></tr></thead>
          <tbody>{results.map(({ project_id, memory }) => (
            <tr key={project_id + ':' + memory.id}>
              <td>{project_id}</td>
              <td><Link to={'/p/' + encodeURIComponent(project_id) + '/memories/' + encodeURIComponent(memory.name)}>{memory.name}</Link></td>
              <td><span className={'type-badge type-' + memory.type}>{memory.type}</span></td>
              <td>{memory.description}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </main>
  );
}
