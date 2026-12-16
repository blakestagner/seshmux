'use client';
// Slides cards from their old column to the new one. Keyed by data-flip-id rather than by
// element, because a card that changes column is a new DOM node.

import { useLayoutEffect, useRef, type RefObject } from 'react';

/** `boardRef` must be positioned (it is the cards' offsetParent). */
export function useFlip(boardRef: RefObject<HTMLElement | null>): void {
  const prev = useRef<{ width: number; pos: Map<string, { x: number; y: number }> } | null>(null);
  // No deps: positions can change on any render, and the next move needs the latest.
  useLayoutEffect(() => {
    const board = boardRef.current;
    if (!board) return;
    const width = board.clientWidth;
    const pos = new Map<string, { x: number; y: number }>();
    // A resize moves every card; that is not a card changing column.
    const animate =
      prev.current?.width === width && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const el of board.querySelectorAll<HTMLElement>('[data-flip-id]')) {
      const id = el.dataset.flipId!;
      const now = { x: el.offsetLeft, y: el.offsetTop };
      pos.set(id, now);
      const old = prev.current?.pos.get(id);
      if (animate && old && old.x !== now.x) {
        el.animate(
          [{ transform: `translate(${old.x - now.x}px, ${old.y - now.y}px)` }, { transform: 'none' }],
          { duration: 400, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
        );
      }
    }
    prev.current = { width, pos };
  });
}
