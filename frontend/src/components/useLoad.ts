import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Loads data with loading/error state; `reload` re-runs without flashing the loading state.
 * Pass `{ intervalMs }` to quietly re-run the loader on an interval (skipped while the tab is hidden).
 */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = [], opts: { intervalMs?: number } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try { setData(await fnRef.current()); setError(null); setUpdatedAt(new Date().toISOString()); }
    catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void run(); }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  const { intervalMs } = opts;
  useEffect(() => {
    if (!intervalMs || intervalMs <= 0) return;
    const t = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void run(true);
    }, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, run, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
  return { data, error, loading, updatedAt, reload: () => run(true), setData };
}
