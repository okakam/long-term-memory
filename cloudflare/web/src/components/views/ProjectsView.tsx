import { Link } from 'react-router';

import { formatJst } from '@/lib/datetime';
import type { ProjectSummary } from '@/lib/memory/port';

export function ProjectsView({ projects }: { projects: ProjectSummary[] }) {
  return (
    <main>
      <h1>Projects</h1>
      {projects.length === 0 ? <p>No projects yet. Save a memory via the MCP tools, then it will appear here.</p> : (
        <table>
          <thead><tr><th>Project</th><th>Memories</th><th>Last updated (JST)</th></tr></thead>
          <tbody>{projects.map((project) => (
            <tr key={project.id}>
              <td><Link to={'/p/' + encodeURIComponent(project.id)}>{project.id}</Link>{project.shared ? <span className="tag">shared</span> : null}</td>
              <td>{project.count}</td>
              <td>{project.updated_at ? formatJst(project.updated_at) : '—'}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </main>
  );
}
