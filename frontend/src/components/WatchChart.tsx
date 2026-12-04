/** The chart card of the Watchlist's chart view (SAHI app): name, price and today's change, the interval badge, then the price as
 *  an area (or candles) with volume bars under it, a price scale on the right and the last price in a pill. Plain SVG, so a long list
 *  of cards stays light. Candles load only while a card is on screen and are shared by every card of the same stock. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../services/api";
import { RETRY_DELAYS } from "../charts/useCandles";
import { Flash } from "./ui";
import { useIsDark } from "../theme";

export type ChartType = "area" | "candle";
export type Range = "1D" | "1W" | "1M";
export const RANGE_TF: Record<Range, string> = { "1D": "5m", "1W": "30m", "1M": "1h" };
const RANGE_SESSIONS: Record<Range, number> = { "1D": 1, "1W": 5, "1M": 22 };

interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }

/* ---------------------------------------------------------------- shared candle cache (one request per stock and interval) */
const FRESH_MS = 60_000;
const cache = new Map<string, { at: number; data: Candle[] }>();
const inflight = new Map<string, Promise<Candle[]>>();
let running = 0;
const queue: (() => void)[] = [];
/** at most two candle requests at a time: the broker rate-limits bursts */
function slot<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const go = () => { running++; fn().then(resolve, reject).finally(() => { running--; queue.shift()?.(); }); };
    if (running < 2) go(); else queue.push(go);
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function loadCandles(symbol: string, exchange: string, tf: string): Promise<Candle[]> {
  const key = `${exchange}:${symbol}:${tf}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < FRESH_MS) return Promise.resolve(hit.data);
  const busy = inflight.get(key);
  if (busy) return busy;
  const url = `/api/market/candles?symbol=${encodeURIComponent(symbol)}&exchange=${exchange}&timeframe=${tf}`;
  const p = slot(async () => {
    for (let n = 0; ; n++) {
      try { return (await api<{ candles: Candle[] }>(url)).candles; } catch (e) {
        if (e instanceof ApiError && [429, 502, 503, 504].includes(e.status) && n < RETRY_DELAYS.length) { await sleep(RETRY_DELAYS[n]); continue; }
        throw e;
      }
    }
  }).then((data) => { cache.set(key, { at: Date.now(), data }); return data; }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function useOnScreen<T extends Element>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") { setOn(true); return; }
    const io = new IntersectionObserver(([e]) => setOn(e.isIntersecting), { rootMargin: "200px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return [ref, on];
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setW(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/* ---------------------------------------------------------------- the chart */
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayOf = (t: number) => Math.floor(t / 86400);
const hhmm = (t: number) => { const d = new Date(t * 1000); return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`; };
const dayMon = (t: number) => { const d = new Date(t * 1000); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`; };

function niceStep(span: number, count: number) {
  const raw = span / Math.max(1, count);
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
}
const tickText = (v: number, step: number) => (step >= 1 ? String(Math.round(v)) : v.toFixed(step >= 0.1 ? 1 : 2));
const lastText = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(1) : v.toFixed(2));

// geometry, measured from the SAHI app (css px): the plot is 164 tall, the time labels sit 13.5 under it, the price column is 46 wide
const PLOT_H = 164, LABEL_W = 46, PAD_L = 12.5, SVG_H = 196, VOL_H = 41;

function Plot({ candles, width, type, up, exchange, range, ltp }: {
  candles: Candle[]; width: number; type: ChartType; up: boolean; exchange: string; range: Range; ltp: number | null;
}) {
  const dark = useIsDark();
  const color = up ? (dark ? "#2bb383" : "#138258") : (dark ? "#e8736b" : "#d33a3a");
  const plotR = width - LABEL_W;
  const plotW = plotR - PAD_L;
  const bars = candles.map((c, i) => (i === candles.length - 1 && ltp != null ? { ...c, close: ltp, high: Math.max(c.high, ltp), low: Math.min(c.low, ltp) } : c));
  const n = bars.length;
  // 1D: the session's clock (09:15-15:30, MCX 09:00-23:30) so a live day fills from the left; longer ranges: one slot per bar
  const mcx = exchange === "MCX";
  const open = (mcx ? 9 * 60 : 9 * 60 + 15) * 60, close = (mcx ? 23 * 60 + 30 : 15 * 60 + 30) * 60;
  const day0 = dayOf(bars[0].time) * 86400;
  const X = range === "1D"
    ? (i: number) => PAD_L + Math.min(1, Math.max(0, (bars[i].time - day0 - open) / (close - open))) * plotW
    : (i: number) => PAD_L + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const slot = range === "1D" ? (plotW * 300) / (close - open) : plotW / Math.max(1, n);
  const lo = Math.min(...bars.map((b) => (type === "candle" ? b.low : b.close)));
  const hi = Math.max(...bars.map((b) => (type === "candle" ? b.high : b.close)));
  const pad = (hi - lo || hi * 0.01 || 1) * 0.12;
  const yLo = lo - pad, yHi = hi + pad;
  const top = 8, bottom = PLOT_H - VOL_H * 0.55;          // price leaves room for the volume bars under it
  const Y = (v: number) => top + (1 - (v - yLo) / (yHi - yLo)) * (bottom - top);
  const vMax = Math.max(1, ...bars.map((b) => b.volume));
  const step = niceStep(yHi - yLo, 2);
  const ticks: number[] = [];
  for (let v = Math.ceil(yLo / step) * step; v <= yHi; v += step) ticks.push(v);
  const last = bars[n - 1];
  const lx = X(n - 1), ly = Y(last.close);

  const line = bars.map((b, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${Y(b.close).toFixed(1)}`).join("");
  const area = `${line}L${lx.toFixed(1)} ${PLOT_H}L${X(0).toFixed(1)} ${PLOT_H}Z`;
  const gid = `wg${up ? "u" : "d"}${dark ? "k" : "l"}`;

  // time labels: the date at the start, then every 2 hours (1D) / a few dates (longer ranges)
  const labels: { x: number; text: string; bold?: boolean }[] = [];
  if (range === "1D") {
    labels.push({ x: PAD_L, text: dayMon(bars[0].time), bold: true });
    for (let m = open + 7200; m <= close; m += 7200) labels.push({ x: PAD_L + ((m - open) / (close - open)) * plotW, text: hhmm(day0 + m) });
  } else {
    const starts = bars.map((b, i) => (i === 0 || dayOf(b.time) !== dayOf(bars[i - 1].time) ? i : -1)).filter((i) => i >= 0);
    const every = Math.max(1, Math.ceil(starts.length / 4));
    starts.filter((_, k) => k % every === 0).forEach((i) => labels.push({ x: X(i), text: dayMon(bars[i].time) }));
  }
  const axis = dark ? "#2e2e2e" : "#e6e6e6", text = dark ? "#a3a3a3" : "#555";

  return (
    <svg width={width} height={SVG_H} className="block" aria-hidden>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity={dark ? 0.28 : 0.22} /><stop offset="1" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      {/* volume */}
      {bars.map((b, i) => {
        const h = Math.max(1, (b.volume / vMax) * VOL_H);
        const w = Math.max(1, Math.min(4, slot * 0.6));
        return <rect key={`v${i}`} x={X(i) - w / 2} y={PLOT_H - h} width={w} height={h} fill={b.close >= b.open ? "#1a9a6b" : "#e0457b"} opacity={0.32} />;
      })}
      {type === "area" ? (
        <>
          <path d={area} fill={`url(#${gid})`} />
          <path d={line} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" />
        </>
      ) : bars.map((b, i) => {
        const c = b.close >= b.open ? (dark ? "#2bb383" : "#138258") : (dark ? "#e8736b" : "#d33a3a");
        const w = Math.max(1, Math.min(6, slot * 0.6));
        return (
          <g key={`c${i}`}>
            <line x1={X(i)} x2={X(i)} y1={Y(b.high)} y2={Y(b.low)} stroke={c} strokeWidth="1" />
            <rect x={X(i) - w / 2} y={Math.min(Y(b.open), Y(b.close))} width={w} height={Math.max(1, Math.abs(Y(b.open) - Y(b.close)))} fill={c} />
          </g>
        );
      })}
      {/* axes */}
      <line x1={PAD_L} x2={plotR} y1={PLOT_H + 0.5} y2={PLOT_H + 0.5} stroke={axis} />
      <line x1={plotR + 0.5} x2={plotR + 0.5} y1={0} y2={PLOT_H + 20} stroke={axis} />
      {ticks.map((t) => (Math.abs(Y(t) - ly) > 14 ? <text key={t} x={plotR + 5} y={Y(t) + 3.5} fontSize="10.25" fill={text}>{tickText(t, step)}</text> : null))}
      {labels.map((l) => (l.x <= plotR - 8 ? <text key={l.text + l.x} x={l.x} y={PLOT_H + 15.5} fontSize="10.25" fill={text} fontWeight={l.bold ? 600 : 400}
                                                     textAnchor={l.x - PAD_L < 14 ? "start" : "middle"}>{l.text}</text> : null))}
      {/* last price: dot, dashed lead and the pill on the scale */}
      <line x1={lx + 4} x2={plotR - 4} y1={ly} y2={ly} stroke={color} strokeDasharray="3 3" />
      <circle cx={lx} cy={ly} r="3.2" fill={color} />
      {/* rounded on the left, square against the card edge on the right, like SAHI */}
      <path d={`M${plotR + 4} ${ly - 8.5}H${plotR + LABEL_W}V${ly + 8.5}H${plotR + 4}a8.5 8.5 0 0 1 0 -17Z`} fill={color} />
      <text x={plotR + LABEL_W / 2} y={ly + 4.2} fontSize="12" fill="#fff" textAnchor="middle">{lastText(last.close)}</text>
    </svg>
  );
}

/* ---------------------------------------------------------------- the card */
export interface ChartRow {
  symbol: string; exchange: string; name: string; to: string;
  /** what the candles API wants (an index key, a futures contract) */
  candleSymbol: string; candleExchange: string;
  ltp: string | number | null; change: string | number | null; pct: string | number | null; prev_close?: string | number | null;
}

export function WatchChartCard({ r, type, range }: { r: ChartRow; type: ChartType; range: Range }) {
  const [box, on] = useOnScreen<HTMLDivElement>();
  const [wrap, width] = useWidth<HTMLDivElement>();
  const [candles, setCandles] = useState<Candle[] | null>(null);
  const [error, setError] = useState("");
  const tf = RANGE_TF[range];
  useEffect(() => {
    if (!on) return;
    let stop = false;
    const get = () => loadCandles(r.candleSymbol, r.candleExchange, tf)
      .then((c) => { if (!stop) { setCandles(c); setError(""); } })
      .catch((e) => { if (!stop) setError((e as Error).message); });
    get();
    const t = setInterval(get, FRESH_MS);
    return () => { stop = true; clearInterval(t); };
  }, [on, r.candleSymbol, r.candleExchange, tf]);

  // the range's sessions only (1D: the latest day)
  const shown = (() => {
    if (!candles?.length) return [];
    const days = [...new Set(candles.map((c) => dayOf(c.time)))].slice(-RANGE_SESSIONS[range]);
    return candles.filter((c) => dayOf(c.time) >= days[0]);
  })();
  const ltp = r.ltp != null && r.ltp !== "" ? Number(r.ltp) : null;
  const up = r.change != null && r.change !== "" ? Number(r.change) >= 0 : shown.length ? shown[shown.length - 1].close >= shown[0].open : true;

  return (
    <div ref={box} className="relative rounded-[16px] border border-[#e3e3e3] dark:border-[#2e2e2e] h-[265px] overflow-hidden">
      <Link to={r.to} className="absolute inset-0 z-[1]" aria-label={r.name} />
      <div className="pl-[12.5px] pr-[12.5px] pt-[12px] flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[16.5px] leading-[22px] text-ink truncate">{r.name}</div>
          <div className="mt-[3px] flex items-baseline gap-[4px] whitespace-nowrap">
            <span className="text-[15.75px] leading-[22px] font-medium text-ink"><Flash value={r.ltp}>{plain(r.ltp)}</Flash></span>
            <span className={`text-[13.75px] ${chgClass(r.change)}`}>{chg(r.change, r.pct)}</span>
            <span className="text-[13.75px] text-[#555] dark:text-[#a3a3a3]">today</span>
          </div>
        </div>
        <span className="shrink-0 h-[23.5px] min-w-[35px] px-[9px] rounded-full bg-[#eeeeee] dark:bg-[#2a2a2a] grid place-items-center text-[13px] text-[#555] dark:text-[#a3a3a3]">{tf}</span>
      </div>
      <div ref={wrap} className="absolute left-0 right-0 bottom-0 h-[196px]">
        {width > 0 && shown.length > 1
          ? <Plot candles={shown} width={width} type={type} up={up} exchange={r.candleExchange} range={range} ltp={ltp} />
          : <div className="h-full grid place-items-center text-[13px] text-muted">{error ? "Chart unavailable" : candles ? "No chart data yet" : <span className="skeleton h-[150px] w-[calc(100%-25px)]" />}</div>}
      </div>
    </div>
  );
}

/** the SAHI watchlist shows prices without digit grouping (1341.60, 156608.00) and a narrow space before the % */
export const plain = (v: string | number | null | undefined) => (v == null || v === "" ? "—" : Number(v).toFixed(2));
export function chg(change: string | number | null | undefined, pct: string | number | null | undefined) {
  if (change == null || change === "" || pct == null || pct === "") return "—";
  const c = Number(change);
  return `${c > 0 ? "+" : ""}${c.toFixed(2)} (${Math.abs(Number(pct)).toFixed(2)}%)`;
}
/** the watchlist's change text is a deeper green / red than the app's P&L tones (sampled from the SAHI screens) */
export function chgClass(change: string | number | null | undefined) {
  if (change == null || change === "") return "text-muted";
  const n = Number(change);
  return n > 0 ? "text-[#1d7f5c] dark:text-up" : n < 0 ? "text-[#963c3e] dark:text-down" : "text-[#555] dark:text-[#a3a3a3]";
}
