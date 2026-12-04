/** Sections of the stock page under the chart: the tool tiles, market depth, live snapshot and similar stocks. */
import { ChartLine, ChevronDown, Link as LinkIcon, Zap } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api } from "../services/api";
import { pnlClass, price } from "../utils/format";
import { useLiveRows } from "../utils/liveSocket";
import type { QuoteRow } from "./market";

export interface Level { price: number | null; qty: number; orders: number }
export interface Snapshot {
  symbol: string; exchange: string; is_index: boolean;
  ltp: number | null; open: number | null; high: number | null; low: number | null; prev_close: number | null;
  week52_high: number | null; week52_low: number | null; volume: number; avg_price: number | null;
  upper_circuit: number | null; lower_circuit: number | null; oi: number;
  total_buy_qty: number; total_sell_qty: number; bids: Level[]; asks: Level[];
}

const qtyText = (n: number) => n.toLocaleString("en-IN");

/** The broker's FULL quote of one instrument, refreshed every 3 s while the page is visible. */
export function useSnapshot(symbol: string | null, exchange: string): Snapshot | null {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  useEffect(() => {
    setSnap(null);
    if (!symbol) return;
    let stop = false;
    const load = () => {
      if (document.hidden) return;
      api<Snapshot>(`/api/market/snapshot/${encodeURIComponent(symbol)}?exchange=${exchange}`).then((s) => !stop && setSnap(s)).catch(() => {});
    };
    load();
    const t = setInterval(load, 3000);
    return () => { stop = true; clearInterval(t); };
  }, [symbol, exchange]);
  return snap;
}

/* ---------------------------------------------------------------- tool tiles */
const MAROON = "#7a1149";

function StockScalperGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 13 9 7l4 4 8-8" /><path d="M3 20l6-6 4 4 8-8" />
    </svg>
  );
}
function Badge({ children }: { children: ReactNode }) {
  return <span className="h-[24px] w-[24px] lg:h-[28px] lg:w-[28px] rounded-[7px] grid place-items-center" style={{ background: MAROON }}>{children}</span>;
}

export interface Tile { key: string; label: ReactNode; onClick: () => void }
export const TILE_ICONS: Record<string, ReactNode> = {
  stockScalper: <Badge><StockScalperGlyph /></Badge>,
  futures: <ChartLine size={26} strokeWidth={1.7} className="text-ink" />,
  optionChain: <Badge><LinkIcon size={14} strokeWidth={2.6} color="#fff" /></Badge>,
  optionsScalper: <Badge><Zap size={14} strokeWidth={2.4} color="#fff" /></Badge>,
};

/** Stock Scalper · Futures · Option Chain · Options Scalper */
export function ToolTiles({ tiles }: { tiles: Tile[] }) {
  if (!tiles.length) return null;
  return (
    <div className="grid grid-cols-4 gap-2.5 lg:gap-3 px-4 lg:px-0 pt-2 pb-6">
      {tiles.map((t) => (
        <button key={t.key} onClick={t.onClick}
                className="min-w-0 h-[56px] lg:h-[68px] rounded-[14px] bg-[#efefef] dark:bg-[#2a2a2a] flex flex-col items-center justify-center gap-[3px] px-1 press hover:bg-[#e8e8e8] dark:hover:bg-[#2a2a2a] active:brightness-95">
          {TILE_ICONS[t.key]}
          <span className="text-[12px] lg:text-[13.5px] leading-[13px] lg:leading-[15px] text-ink text-center">{t.label}</span>
        </button>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------- market depth */
export function MarketDepth({ snap }: { snap: Snapshot | null }) {
  const rows = (list: Level[] | undefined) => Array.from({ length: 5 }, (_, i) => list?.[i] ?? { price: null, qty: 0, orders: 0 });
  const bids = rows(snap?.bids), asks = rows(snap?.asks);
  const maxBid = Math.max(1, ...bids.map((b) => b.qty)), maxAsk = Math.max(1, ...asks.map((a) => a.qty));
  const cell = "h-9 lg:h-10 relative flex items-center justify-between text-[16px] lg:text-[17px] tabular-nums";
  return (
    <section className="px-4 lg:px-0 pt-7 pb-1">
      <h2 className="text-[18px] lg:text-[20px] text-ink mb-5">Market depth</h2>
      <div className="grid grid-cols-2 gap-x-3 lg:gap-x-4">
        <div>
          <div className="flex justify-between pb-3 border-b border-line text-[14px] lg:text-[15px] text-muted"><span>Quantity</span><span>Bid</span></div>
          <div className="pt-2.5">
            {bids.map((b, i) => (
              <div key={i} className={cell}>
                <span className="absolute left-0 top-1 bottom-1 bg-[#d9fbe7] dark:bg-[#16352a] transition-[width] duration-300" style={{ width: `${(b.qty / maxBid) * 50}%` }} />
                <span className="relative pl-1">{b.price ? b.qty : "—"}</span>
                <span className="relative">{b.price ? price(b.price) : "—"}</span>
              </div>
            ))}
          </div>
        </div>
        <div>
          <div className="flex justify-between pb-3 border-b border-line text-[14px] lg:text-[15px] text-muted"><span>Offer</span><span>Quantity</span></div>
          <div className="pt-2.5">
            {asks.map((a, i) => (
              <div key={i} className={cell}>
                <span className="absolute right-0 top-1 bottom-1 bg-[#fde3e1] dark:bg-[#3a1f1f] transition-[width] duration-300" style={{ width: `${(a.qty / maxAsk) * 50}%` }} />
                <span className="relative">{a.price ? price(a.price) : "—"}</span>
                <span className="relative pr-1">{a.price ? a.qty : "—"}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-2 border-t border-line flex justify-between py-4 lg:py-5 text-[16px] lg:text-[17px] tabular-nums">
        <span className="pl-1">{snap ? qtyText(snap.total_buy_qty) : "—"}</span>
        <span className="pr-1">{snap ? qtyText(snap.total_sell_qty) : "—"}</span>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- live snapshot */
function Marker() {
  return (
    <svg width="14" height="26" viewBox="0 0 14 26" fill="none" className="stroke-ink" strokeWidth="2" strokeLinejoin="round">
      <path d="M7 1v16" /><path d="M7 16.5 2 24h10z" />
    </svg>
  );
}

function RangeRow({ lowLabel, low, highLabel, high, at }: { lowLabel: string; low: number | null; highLabel: string; high: number | null; at: number | null }) {
  const pct = low != null && high != null && at != null && high > low ? Math.min(100, Math.max(0, ((at - low) / (high - low)) * 100)) : null;
  return (
    <div className="grid grid-cols-[auto_1fr_auto] items-center gap-4 lg:gap-6">
      <div>
        <div className="text-[13.5px] lg:text-[14.5px] text-muted">{lowLabel}</div>
        <div className="text-[16px] lg:text-[17px] mt-0.5 tabular-nums">{low != null ? price(low) : "—"}</div>
      </div>
      <div className="relative h-[14px] mt-4 rounded-[3px] bg-[#d9fbe7] dark:bg-[#16352a]">
        {pct != null && <span className="absolute -top-[9px] -translate-x-1/2 transition-[left] duration-500" style={{ left: `${pct}%` }}><Marker /></span>}
      </div>
      <div className="text-right">
        <div className="text-[13.5px] lg:text-[14.5px] text-muted">{highLabel}</div>
        <div className="text-[16px] lg:text-[17px] mt-0.5 tabular-nums">{high != null ? price(high) : "—"}</div>
      </div>
    </div>
  );
}

export function LiveSnapshot({ snap, ltp }: { snap: Snapshot | null; ltp: number | null }) {
  const [more, setMore] = useState(false);
  const at = ltp ?? snap?.ltp ?? null;
  // the live price can run past the last polled day range
  const dayLow = snap?.low != null && at != null ? Math.min(snap.low, at) : snap?.low ?? null;
  const dayHigh = snap?.high != null && at != null ? Math.max(snap.high, at) : snap?.high ?? null;
  const stats: [string, string][] = snap ? [
    ["Open", snap.open != null ? price(snap.open) : "—"],
    ["Prev. close", snap.prev_close != null ? price(snap.prev_close) : "—"],
    ["Volume", snap.volume ? qtyText(snap.volume) : "—"],
    ["Avg. trade price", snap.avg_price != null ? price(snap.avg_price) : "—"],
    ...(snap.is_index ? [] : [
      ["Lower circuit", snap.lower_circuit != null ? price(snap.lower_circuit) : "—"],
      ["Upper circuit", snap.upper_circuit != null ? price(snap.upper_circuit) : "—"],
    ] as [string, string][]),
    ...(snap.oi ? [["Open interest", qtyText(snap.oi)]] as [string, string][] : []),
  ] : [];
  return (
    <section className="px-4 lg:px-0 pt-7">
      <h2 className="text-[18px] lg:text-[20px] text-ink mb-4">Live snapshot</h2>
      <div className="space-y-6">
        <RangeRow lowLabel="Today's low" low={dayLow} highLabel="Today's high" high={dayHigh} at={at} />
        {/* the broker sends no 52-week range for indices */}
        {!(snap && snap.week52_low == null && snap.week52_high == null) &&
          <RangeRow lowLabel="52 W Low" low={snap?.week52_low ?? null} highLabel="52 W High" high={snap?.week52_high ?? null} at={at} />}
      </div>
      {more && (
        <div className="grid grid-cols-2 gap-x-6 gap-y-5 pt-7 animate-fade">
          {stats.map(([k, v], i) => (
            <div key={k} className={i % 2 ? "text-right" : ""}>
              <div className="text-[13.5px] lg:text-[14.5px] text-muted">{k}</div>
              <div className="text-[16px] lg:text-[17px] mt-0.5 tabular-nums">{v}</div>
            </div>
          ))}
        </div>
      )}
      <button onClick={() => setMore(!more)} className="mt-6 w-full flex items-center justify-between border-t border-line py-5 text-[16px] lg:text-[17px] text-muted transition-colors hover:text-ink active:opacity-60">
        {more ? "Show less" : "Show more"}
        <ChevronDown size={22} strokeWidth={1.6} className={`transition-transform duration-200 ${more ? "rotate-180" : ""}`} />
      </button>
    </section>
  );
}

/* ---------------------------------------------------------------- similar stocks */
interface Similar { symbol: string; name: string | null; full_name: string | null; industry: string | null; items: (QuoteRow & { name: string })[] }

export function SimilarStocks({ symbol }: { symbol: string }) {
  const [data, setData] = useState<Similar | null>(null);
  useEffect(() => {
    let stop = false;
    setData(null);
    api<Similar>(`/api/market/similar/${encodeURIComponent(symbol)}`).then((d) => !stop && setData(d)).catch(() => {});
    return () => { stop = true; };
  }, [symbol]);
  const items = useMemo(() => data?.items ?? [], [data]);
  const rows = useLiveRows(items);
  if (!data || !rows.length) return null;
  return (
    <section className="pt-7 pb-7">
      <h2 className="text-[18px] lg:text-[20px] text-ink px-4 lg:px-0">Similar Stocks</h2>
      <p className="px-4 lg:px-0 mt-2.5 text-[15px] lg:text-[16px] leading-[1.3] text-[#555] dark:text-[#a3a3a3]">
        {data.full_name} operates in {data.industry} industry. Here are other {data.industry} stocks for you:
      </p>
      <div className="mt-4 flex gap-2.5 lg:gap-3 overflow-x-auto no-scrollbar px-4 lg:px-0">
        {rows.map((r) => (
          <Link key={r.symbol} to={`/trade?symbol=${encodeURIComponent(r.symbol)}&exchange=${r.exchange}`}
                onClick={() => window.scrollTo({ top: 0 })}
                className="shrink-0 min-w-[130px] lg:min-w-[150px] rounded-[18px] border border-line px-4 py-3.5 press hover:border-[#cfcfcf] dark:hover:border-[#4a4a4a] active:bg-soft">
            <div className="text-[15px] lg:text-[16px] text-ink whitespace-nowrap">{r.name}</div>
            <div className="mt-2.5 text-[16.5px] lg:text-[17.5px] tabular-nums">{r.ltp != null ? Number(r.ltp).toFixed(2) : "—"}</div>
            {r.change != null && r.pct != null && <div className={`text-[14px] lg:text-[15px] tabular-nums whitespace-nowrap ${pnlClass(r.change)}`}>{Number(r.change) > 0 ? "+" : ""}{Number(r.change).toFixed(2)} ({Math.abs(Number(r.pct)).toFixed(2)}%)</div>}
          </Link>
        ))}
      </div>
    </section>
  );
}
