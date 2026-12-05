import { useEffect, useState } from "react";
import { api } from "../services/api";

/** GET `path` now and every `ms` while the page is visible; keeps the last good data when a refresh fails. */
export function usePolled<T>(path: string | null, ms: number): { data: T | null; error: string } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!path) return;
    let stop = false;
    const load = () => { if (document.hidden) return; api<T>(path).then((d) => { if (!stop) { setData(d); setError(""); } }).catch((e) => { if (!stop) setError(e.message); }); };
    load();
    const t = setInterval(load, ms);
    return () => { stop = true; clearInterval(t); };
  }, [path, ms]);
  return { data, error };
}
