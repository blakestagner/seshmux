'use client';
// The models each agent can be started on, and which agents can lead.

import { useEffect, useState } from 'react';
import type { ProviderId } from './types';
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

/** null until loaded, and when loading failed. */
function useLoaded() {
  const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof getModels>> | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadModels()
      .then((m) => !cancelled && setLoaded(m))
      .catch(() => {}); // the CLI default still works
    return () => {
      cancelled = true;
    };
  }, []);
  return loaded;
}

const NONE: Models = {};

export function useModels(): Models {
  return useLoaded()?.models ?? NONE;
}

/** The agents that can be a lead. null = not known yet. */
export function useCanLead(): ProviderId[] | null {
  return useLoaded()?.canLead ?? null;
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
