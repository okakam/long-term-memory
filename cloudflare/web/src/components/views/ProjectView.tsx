import { useState } from 'react';
import { Link } from 'react-router';

import { DeckStage, useDive, type Deck } from '../../cinema/DeckStage';
import type { Accent } from '../../cinema/scenes';
import { MEMORY_TYPES, type MemoryType } from '@/lib/memory/types';

const accents: Accent[] = ['azure', 'amber', 'cyan'];

export function ProjectView({ slug, counts }: { slug: string; counts: Record<MemoryType, number> }) {
  const { target, dive } = useDive();
  const [lit, setLit] = useState<string | null>(null);
  const base = '/p/' + encodeURIComponent(slug);
  const decks = MEMORY_TYPES.map((type, index): Deck => ({
    id: type, value: counts[type], to: base + '/memories?type=' + type, accent: accents[index % accents.length],
  }));
  const total = decks.reduce((sum, deck) => sum + deck.value, 0);

  return (
    <main className="home">
      <header className="home-heading">
        <p className="crumbs"><Link to="/">Projects</Link> / {slug}</p>
        <h1>{slug}{slug === '__shared__' ? <span className="tag">shared</span> : null}</h1>
        <p className="hero-stats">{total} memories</p>
      </header>
      <DeckStage decks={decks} target={target} lit={lit} onLight={setLit} onSelect={(deck) => dive(deck)} />
      <div className="data-panel">
        <ul className="type-list">{decks.map((deck) => (
          <li
            key={deck.id}
            data-accent={deck.accent}
            className={lit === deck.id ? 'is-lit' : undefined}
            onPointerEnter={() => setLit(deck.id)}
            onPointerLeave={() => setLit(null)}
          >
            <Link to={deck.to} onClick={(event) => dive(deck, event)}>{deck.id}</Link>: {deck.value}
            <i aria-hidden="true" style={{ width: (total > 0 ? (deck.value / total) * 100 : 0) + '%' }} />
          </li>
        ))}</ul>
        <p className="actions">
          <Link className="button-primary" to={base + '/memories'}>Browse memories</Link>
          <Link className="button-secondary" to={base + '/graph'}>Knowledge graph</Link>
        </p>
      </div>
    </main>
  );
}
