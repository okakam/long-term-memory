import { useState } from 'react';
import { Link } from 'react-router';

import { DeckStage, useDive, type Deck } from '../../cinema/DeckStage';
import { ReelNumber } from '../../cinema/ReelNumber';
import type { Accent } from '../../cinema/scenes';
import { formatJst } from '@/lib/datetime';
import type { ProjectSummary } from '@/lib/memory/port';

const accents: Accent[] = ['cyan', 'azure', 'amber'];

export function ProjectsView({ projects }: { projects: ProjectSummary[] }) {
  const [lit, setLit] = useState<string | null>(null);
  const decks = projects.map((project, index): Deck => ({
    id: project.id, value: project.count, to: '/p/' + encodeURIComponent(project.id), accent: accents[index % accents.length],
  }));
  const { target, dive } = useDive(decks);

  return (
    <main className="home">
      <header className="home-heading">
        <p className="eyebrow">Memory sectors</p>
        <h1>Projects</h1>
        <p className="hero-stats">
          <span><ReelNumber value={projects.reduce((total, project) => total + project.count, 0)} /> memories</span>
          <span><ReelNumber value={projects.length} /> sectors</span>
        </p>
      </header>
      {projects.length === 0 ? <p>No projects yet. Save a memory via the MCP tools, then it will appear here.</p> : (
        <>
          <DeckStage decks={decks} target={target} lit={lit} onLight={setLit} onSelect={(deck) => dive(deck)} />
          <div className="data-panel">
            <table className="sector-table">
              <thead><tr><th>Project</th><th>Memories</th><th>Last updated (JST)</th></tr></thead>
              <tbody>{projects.map((project, index) => (
                <tr
                  key={project.id}
                  data-accent={decks[index].accent}
                  className={lit === project.id ? 'is-lit' : undefined}
                  onPointerEnter={() => setLit(project.id)}
                  onPointerLeave={() => setLit(null)}
                >
                  <td>
                    <Link
                      to={decks[index].to}
                      onClick={(event) => dive(decks[index], event)}
                      onFocus={() => setLit(project.id)}
                      onBlur={() => setLit(null)}
                    >{project.id}</Link>{project.shared ? <span className="tag">shared</span> : null}
                  </td>
                  <td>{project.count}</td>
                  <td>{project.updated_at ? formatJst(project.updated_at) : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}
    </main>
  );
}
