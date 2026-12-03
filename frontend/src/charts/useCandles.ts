import { useEffect, useState } from "react";
import { api, ApiError } from "../services/api";

/** Waits (ms) before each automatic retry when SAHI is rate limiting (HTTP 429) or did not answer (502 / 503 / 504). */
export const RETRY_DELAYS = [2000, 4000, 7000, 12000];

/** Loads /api/market/candles. A rate-limit refusal is retried automatically with backoff instead of leaving the chart on an error;
 *  any other error (unknown symbol, broker down) is shown straight away. `reload()` starts over after the retries run out. */
export function useCandles<T>(symbol: string, exchange: string, timeframe: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);        // the retry in progress (0 = first attempt)
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true); setError(""); setData(null); setRetry(0);
    const url = `/api/market/candles?symbol=${encodeURIComponent(symbol)}&exchange=${exchange}&timeframe=${timeframe}`;
    const attempt = (n: number) => {
      api<T>(url)
        .then((r) => { if (!stale) { setData(r); setLoading(false); } })
        .catch((e) => {
          if (stale) return;
          // rate limited (429) or a broker hiccup (502 / 503 / 504): try again with backoff before showing an error
          if (e instanceof ApiError && [429, 502, 503, 504].includes(e.status) && n < RETRY_DELAYS.length) {
            setRetry(n + 1);
            timer = setTimeout(() => attempt(n + 1), RETRY_DELAYS[n]);
            return;
          }
          setError(e.message); setLoading(false);
        });
    };
    attempt(0);
    return () => { stale = true; if (timer) clearTimeout(timer); };
  }, [symbol, exchange, timeframe, nonce]);

  return { data, error, loading, retrying: loading && retry > 0, reload: () => setNonce((x) => x + 1) };
}
