// Text typed into a dialog, kept until it is sent: closing the dialog, jumping to a terminal and
// reloading the page don't lose it.

import { useState } from 'react';

/** Per browser tab. `set('')` forgets it. */
export function useDraft(key: string): [string, (value: string) => void] {
  const [, redraw] = useState(0);
  const name = `seshmux-draft ${key}`;
  return [
    sessionStorage.getItem(name) ?? '',
    (value) => {
      if (value) sessionStorage.setItem(name, value);
      else sessionStorage.removeItem(name);
      redraw((n) => n + 1);
    },
  ];
}
