// What the server knows about tasks, leads, plans and runs. One loader for the whole page, so the
// top bar and the notifications can say what needs the user while the board itself is not shown.

import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectionLost, getTasks, type ClosedLead, type Lead, type Plan, type Task } from './api';
import type { Run } from './runs';
import { throttled, type Throttled } from './throttle';

export const RETRY_MS = 2000;

export type Board = ReturnType<typeof useBoard>;

/** Loads again when `ping` changes. `request` asks for it at any other time. */
export function useBoard(ping: unknown) {
  const [tasks, setTasks] = useState<Task[] | null>(null); // null = not loaded yet
  const [leads, setLeads] = useState<Lead[]>([]);
  const [closedLeads, setClosedLeads] = useState<ClosedLead[]>([]);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [allRuns, setAllRuns] = useState<Run[]>([]);
  const [offline, setOffline] = useState(false);
  // The server answers but can't give the board. It stays until a load works, so it can't be dismissed.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loads, setLoads] = useState(0); // counts the loads that worked
  const [listed, setListed] = useState(0); // counts changes of the task list
  const loaderRef = useRef<Throttled | null>(null);
  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let seen = '';
    const loader = throttled(() =>
      getTasks()
        .then((r) => {
          if (cancelled) return;
          setOffline(false);
          setLoadError(null);
          setTasks(r.tasks);
          setLeads(r.leads);
          setClosedLeads(r.closedLeads);
          setPlans(r.plans);
          setAllRuns(r.runs);
          setLoads((n) => n + 1);
          const list = JSON.stringify(r.tasks);
          if (list !== seen) setListed((n) => n + 1);
          seen = list;
        })
        .catch((e: Error) => {
          if (cancelled) return;
          const lost = e instanceof ConnectionLost;
          // What is shown stays, and this is tried until it works: a repaired file sends no event.
          if (lost) setOffline(true);
          else setLoadError(e.message);
          clearTimeout(retry);
          retry = setTimeout(loader.request, lost ? RETRY_MS : RETRY_MS * 5);
        }),
    );
    loaderRef.current = loader;
    return () => {
      cancelled = true;
      clearTimeout(retry);
      loader.stop();
    };
  }, []);
  const request = useCallback(() => loaderRef.current?.request(), []);
  useEffect(request, [ping, request]);
  return {
    tasks, leads, closedLeads, plans, allRuns, offline, loadError, loads, listed, request,
    setTasks, setLeads, setClosedLeads, setPlans,
  };
}
