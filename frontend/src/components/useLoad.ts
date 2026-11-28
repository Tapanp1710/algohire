import { useCallback, useEffect, useRef, useState } from 'react';

/** Loads data with loading/error state; `reload` re-runs without flashing the loading state. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try { setData(await fnRef.current()); setError(null); }
    catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void run(); }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return { data, error, loading, reload: () => run(true), setData };
}
