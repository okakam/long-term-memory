import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from 'react';
import { useNavigate, useNavigation } from 'react-router';

import { deckLayout } from './deck-layout';
import { useReducedMotion } from './motion';
import type { MemoryType } from '@/lib/memory/types';

import type { Accent } from './scenes';

export interface Deck {
  id: string;
  value: number;
  to: string;
  /** 色。`globals.css`の`data-accent`で引く。 */
  accent: Accent | MemoryType;
}

/** `cinema.css`の`.deck-stage.is-diving`の動きと同じ長さ。 */
const DIVE_MS = 340;
/** これより多いと、1つの立体が小さすぎて見分けられない。残りは一覧から選べる。 */
const MAX_DECKS = 49;

/** 立体へ寄ってから移る。途中で画面を離れるか、別の移動が始まったら、移る予定を取り消す。 */
export function useDive(decks: Deck[]) {
  const navigate = useNavigate();
  const reduced = useReducedMotion();
  const { location: next } = useNavigation();
  const [target, setTarget] = useState<string | null>(null);
  const destination = useRef<string>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  // 応答を待つ間は元の画面が残るので、unmountだけでは後から選んだ移動を守れない。
  useEffect(() => {
    if (next && next.pathname + next.search === destination.current) return;
    clearTimeout(timer.current);
    setTarget(null);
  }, [next]);

  function dive(deck: Deck, event?: MouseEvent) {
    // 新しいtabで開く操作などは、linkの既定の動作に任せる。
    if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
    event?.preventDefault();
    if (reduced || decks.findIndex(({ id }) => id === deck.id) >= MAX_DECKS) {
      void navigate(deck.to);
      return;
    }
    clearTimeout(timer.current);
    destination.current = deck.to;
    setTarget(deck.id);
    timer.current = setTimeout(() => void navigate(deck.to), DIVE_MS);
  }
  return { target, dive };
}

interface DeckStageProps {
  decks: Deck[];
  target: string | null;
  /** 一覧で指している項目。 */
  lit: string | null;
  onLight(id: string | null): void;
  onSelect(deck: Deck): void;
}

/** 件数を高さで表す、半透明の立体の並び。飾りなので読み上げず、同じ操作ができる一覧を必ず横に置く。 */
export function DeckStage({ decks: all, target, lit, onLight, onSelect }: DeckStageProps) {
  const stage = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const decks = all.slice(0, MAX_DECKS);
  const { columns, rows, span, heights } = deckLayout(decks.map((deck) => deck.value));

  function tilt(event: PointerEvent<HTMLDivElement>) {
    if (reduced || event.pointerType === 'touch') return;
    const rect = event.currentTarget.getBoundingClientRect();
    stage.current?.style.setProperty('--tilt-x', String((event.clientX - rect.left) / rect.width - 0.5));
    stage.current?.style.setProperty('--tilt-y', String((event.clientY - rect.top) / rect.height - 0.5));
  }

  function resetTilt() {
    stage.current?.style.removeProperty('--tilt-x');
    stage.current?.style.removeProperty('--tilt-y');
  }

  const targetIndex = decks.findIndex((deck) => deck.id === target);
  const position = (index: number) => ({ '--col': index % columns, '--row': Math.floor(index / columns) });
  const stageStyle = {
    '--span': span, '--cols': columns, '--rows': rows,
    ...(targetIndex >= 0 ? { '--to-col': targetIndex % columns, '--to-row': Math.floor(targetIndex / columns) } : {}),
  } as CSSProperties;

  return (
    <div
      ref={stage}
      className={targetIndex >= 0 ? 'deck-stage is-diving' : 'deck-stage'}
      style={stageStyle}
      aria-hidden="true"
      onPointerMove={tilt}
      onPointerLeave={resetTilt}
    >
      <div className="deck-plane">
        <i className="deck-floor" />
        {decks.map((deck, index) => (
          <div
            key={deck.id}
            data-deck={deck.id}
            data-accent={deck.accent}
            className={'deck' + (deck.id === target ? ' is-target' : '') + (deck.id === lit ? ' is-lit' : '')}
            style={{ ...position(index), '--height': heights[index], '--order': index } as CSSProperties}
            onPointerEnter={() => onLight(deck.id)}
            onPointerLeave={() => onLight(null)}
            onClick={() => onSelect(deck)}
          >
            <i className="deck-side deck-front" />
            <i className="deck-side deck-right" />
            <span className="deck-top" data-label={deck.id.replaceAll('_', ' ').trim()} />
          </div>
        ))}
      </div>
    </div>
  );
}
