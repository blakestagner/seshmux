'use client';
// The models each agent can be started on.

import { useEffect, useState } from 'react';
import { getModels, type ModelOption, type Models } from './api';

/** Shares one request between all callers. A failed one is not kept, so the next caller retries. */
export function loadOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= load().catch((e) => {
      pending = null;
      throw e;
    });
    return pending;
  };
}

const loadModels = loadOnce(getModels);

/** Empty until loaded, and when loading failed. */
export function useModels(): Models {
  const [models, setModels] = useState<Models>({});
  useEffect(() => {
    let cancelled = false;
    loadModels()
      .then((m) => !cancelled && setModels(m))
      .catch(() => {}); // the CLI default still works
    return () => {
      cancelled = true;
    };
  }, []);
  return models;
}

export function modelLabel(list: ModelOption[] | undefined, id: string): string {
  return list?.find((m) => m.id === id)?.label ?? id;
}

/** '' = the CLI's own default. A chosen model the list lacks stays visible, so it is never
 *  shown as the default while the task still holds it. */
export function modelOptions(list: ModelOption[] = [], value: string, none = 'CLI default'): { value: string; label: string }[] {
  const options = [{ value: '', label: none }, ...list.map((m) => ({ value: m.id, label: m.label }))];
  return options.some((o) => o.value === value) ? options : [...options, { value, label: value }];
}
