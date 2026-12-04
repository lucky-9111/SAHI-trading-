/** Watchlist, laid out like the SAHI app (sizes measured from its screens at 2x on a 360 px phone):
 *  My Lists · Stock Scanners · Recently viewed, each as a list, chart cards or two columns; a floating Sort · Search & Add pill. */
import { Check, ChevronDown, Columns2, Filter, Info, List, Plus, Search, Settings, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChartArt } from "../components/art";
import { type QuoteRow } from "../components/market";
import { openSearch } from "../components/search";
import { EmptyState, Flash, Sheet, Skeleton } from "../components/ui";
import { chg, chgClass, plain, WatchChartCard, type ChartRow, type ChartType, type Range } from "../components/WatchChart";
import { api } from "../services/api";
import { useLiveRows } from "../utils/liveSocket";
import { COMMODITY_NAMES, displayName, readRecent } from "../utils/names";

interface Item extends QuoteRow { token?: string; kind?: "stock" | "index" | "future"; contract?: string; expiry?: string | null }
interface WList { id: number; name: string; prices_available: boolean; items: Item[] }
type Mode = "lists" | "scanners" | "recent";
type Layout = "list" | "chart" | "grid";
type Scan = "gainers" | "losers" | "active";
type Universe = "nifty50" | "top200";
type Sort = "default" | "name" | "ltp" | "pct_desc" | "pct_asc";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const KEY = { mode: "sahi_wl_mode", layout: "sahi_wl_layout", chart: "sahi_wl_chart", range: "sahi_wl_range", universe: "sahi_wl_universe", sort: "sahi_wl_sort" };
function usePref<T extends string>(key: string, fallback: T, allowed: readonly T[]): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => { try { const s = localStorage.getItem(key) as T | null; return s && allowed.includes(s) ? s : fallback; } catch { return fallback; } });
  return [v, (n: T) => { setV(n); try { localStorage.setItem(key, n); } catch { /* private mode */ } }];
}

/** "Natural Gas 28 Dec Fut", "NIFTY50", "Reliance Industries" */
function nameOf(i: Item): string {
  if (i.kind === "future") {
    const [, m, d] = (i.expiry ?? "").split("-").map(Number);
    return `${COMMODITY_NAMES[i.symbol] ?? i.symbol}${d ? ` ${String(d).padStart(2, "0")} ${MON[m - 1]}` : ""} Fut`;
  }
  return i.name || displayName(i.symbol);
}
const linkOf = (i: Item) => `/trade?symbol=${encodeURIComponent(i.symbol)}&exchange=${i.kind === "index" && i.exchange === "BSE" ? "BSE" : i.exchange}`;
const chartRow = (i: Item): ChartRow => ({
  symbol: i.symbol, exchange: i.exchange, name: nameOf(i), to: linkOf(i), ltp: i.ltp, change: i.change, pct: i.pct, prev_close: i.prev_close,
  candleSymbol: i.kind === "index" ? (i.name ?? i.symbol) : i.kind === "future" ? (i.contract ?? i.symbol) : i.symbol,
  candleExchange: i.exchange,
});

function sorted(items: Item[], sort: Sort): Item[] {
  if (sort === "default") return items;
  const n = (v: string | null) => (v == null ? -Infinity : Number(v));
  const out = [...items];
  if (sort === "name") out.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  if (sort === "ltp") out.sort((a, b) => n(b.ltp) - n(a.ltp));
  if (sort === "pct_desc") out.sort((a, b) => n(b.pct) - n(a.pct));
  if (sort === "pct_asc") out.sort((a, b) => (a.pct == null ? 1 : b.pct == null ? -1 : Number(a.pct) - Number(b.pct)));
  return out;
}

/* ---------------------------------------------------------------- icons */
function Dots() {
  return <svg width="4" height="16" viewBox="0 0 4 16" fill="currentColor" aria-hidden><circle cx="2" cy="2.5" r="1.25" /><circle cx="2" cy="8" r="1.25" /><circle cx="2" cy="13.5" r="1.25" /></svg>;
}
function ChartViewIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3.5 3.5v17h17" /><path d="M7.5 16.5c3.8 0 6.8-2.6 9.5-9" /><path d="M13.6 7.6l3.5-.8.9 3.4" />
    </svg>
  );
}
function AreaIcon() {
  return (
    <svg width="12.5" height="9" viewBox="0 0 20 14" aria-hidden>
      <path d="M1 13.5V9.2l4.2-3.6 3.6 2.6 4.4-5 5.8 3.6v6.7z" fill="currentColor" opacity=".3" />
      <path d="M1 9.2l4.2-3.6 3.6 2.6 4.4-5 5.8 3.6" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
function CandleIcon() {
  return (
    <svg width="20" height="14" viewBox="0 0 20 14" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden>
      <path d="M5 1v12M10 2v10M15 1.5v11" /><rect x="3.3" y="4" width="3.4" height="5" fill="currentColor" /><rect x="8.3" y="3.5" width="3.4" height="4" /><rect x="13.3" y="5" width="3.4" height="5" fill="currentColor" />
    </svg>
  );
}

/* ---------------------------------------------------------------- small parts */
function ChipBtn({ on, children, onClick }: { on: boolean; children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on}
            className={`shrink-0 h-[32.5px] rounded-full flex items-center whitespace-nowrap text-[14px] press ${on
              ? "border-[1.5px] border-ink pl-[16.5px] pr-[11px] text-ink font-medium"
              : "border border-[#e3e3e3] dark:border-[#2e2e2e] px-[16px] text-[#444] dark:text-[#bdbdbd]"}`}>
      {children}{on && <Check size={17} strokeWidth={1.8} className="ml-[8px]" />}
    </button>
  );
}

function LayoutSwitch({ layout, setLayout }: { layout: Layout; setLayout: (l: Layout) => void }) {
  const items: [Layout, ReactNode, string][] = [["list", <List key="l" size={15.5} strokeWidth={1.8} />, "List view"],
    ["chart", <ChartViewIcon key="c" size={21} />, "Chart view"], ["grid", <Columns2 key="g" size={17} strokeWidth={1.7} />, "Column view"]];
  return (
    <div role="group" aria-label="Layout" className="shrink-0 h-[33px] p-[2px] rounded-full bg-[#dddddd] dark:bg-[#333333] flex gap-[1px]">
      {items.map(([v, icon, label]) => (
        <button key={v} type="button" aria-label={label} aria-pressed={layout === v} onClick={() => setLayout(v)}
                className={`h-full w-[40.5px] rounded-full grid place-items-center transition-colors ${layout === v ? "bg-panel text-ink" : "text-[#444] dark:text-[#a3a3a3]"}`}>{icon}</button>
      ))}
    </div>
  );
}

/** A dropdown pill (chart type · range, universe) with its menu. */
function Menu<T extends string>({ open, setOpen, options, value, onPick, children, label, align = "left" }: {
  open: boolean; setOpen: (o: boolean) => void; options: [T, ReactNode][]; value: T; onPick: (v: T) => void; children: ReactNode; label: string; align?: "left" | "right";
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open, setOpen]);
  return (
    <div ref={ref} className="relative">
      <button type="button" aria-label={label} aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center">{children}</button>
      {open && (
        <div className={`absolute top-[38px] ${align === "right" ? "right-0" : "left-0"} z-40 min-w-[150px] rounded-[16px] bg-pop shadow-float p-1.5 animate-fade`}>
          {options.map(([v, l]) => (
            <button key={v} type="button" onClick={() => { onPick(v); setOpen(false); }}
                    className={`w-full h-[38px] px-3 rounded-[11px] flex items-center justify-between gap-3 text-[15px] whitespace-nowrap ${v === value ? "bg-[#ececec] dark:bg-[#2a2a2a]" : "hover:bg-soft active:bg-soft"}`}>
              {l}{v === value && <Check size={16} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ChartControls({ type, setType, range, setRange }: { type: ChartType; setType: (t: ChartType) => void; range: Range; setRange: (r: Range) => void }) {
  const [m, setM] = useState<"" | "type" | "range">("");
  return (
    <div className="shrink-0 h-[33px] rounded-full border border-[#dedede] dark:border-[#2e2e2e] flex items-center pl-[10px] pr-[8.75px] text-[#333] dark:text-[#d4d4d4]">
      <Menu label="Chart type" open={m === "type"} setOpen={(o) => setM(o ? "type" : "")} value={type} onPick={setType}
            options={[["area", <span key="a" className="flex items-center gap-2.5"><AreaIcon />Area</span>], ["candle", <span key="c" className="flex items-center gap-2.5"><CandleIcon />Candles</span>]]}>
        <span className="text-[#222] dark:text-[#d4d4d4]">{type === "area" ? <AreaIcon /> : <CandleIcon />}</span><ChevronDown size={13} strokeWidth={2} className="ml-[3.75px]" />
      </Menu>
      <span className="ml-[4.75px] mr-[4px] h-[19px] w-px bg-[#dedede] dark:bg-[#3a3a3a]" />
      <Menu label="Range" open={m === "range"} setOpen={(o) => setM(o ? "range" : "")} value={range} onPick={setRange}
            options={[["1D", "1 day"], ["1W", "1 week"], ["1M", "1 month"]]}>
        <span className="text-[14px] text-[#444] dark:text-[#d4d4d4]">{range}</span><ChevronDown size={13} strokeWidth={2} className="ml-[2.25px]" />
      </Menu>
    </div>
  );
}

/** A list row: name and exchange on the left, price and change on the right (82 px tall, divider between rows). */
function Row({ i, edit, onRemove }: { i: Item; edit: boolean; onRemove?: (i: Item) => void }) {
  return (
    <div className="row-hl relative h-[82px] flex items-center gap-3 border-b border-[#e2e2e2] dark:border-[#2e2e2e]">
      {edit && onRemove && <button aria-label={`Remove ${i.symbol}`} onClick={() => onRemove(i)} className="relative z-[1] h-8 w-8 shrink-0 grid place-items-center rounded-full bg-sellbg text-sell animate-fade"><Trash2 size={15} /></button>}
      <Link to={linkOf(i)} className="row-link flex-1 min-w-0 active:opacity-60">
        <div className="relative top-[1.5px] text-[16.25px] leading-[22px] text-ink truncate">{nameOf(i)}</div>
        <div className="relative top-[0.5px] mt-[7.5px] text-[13.5px] leading-[20px] text-[#444] dark:text-[#a3a3a3]">{i.exchange}</div>
      </Link>
      <div className="text-right shrink-0">
        <div className="relative top-[1.5px] text-[16px] leading-[22px] font-medium text-ink"><Flash value={i.ltp}>{plain(i.ltp)}</Flash></div>
        <div className={`relative top-[0.5px] mt-[7.5px] text-[13.5px] leading-[20px] whitespace-nowrap ${chgClass(i.change)}`}>{chg(i.change, i.pct)}</div>
      </div>
    </div>
  );
}

function Items({ items, layout, chart, range, edit, onRemove }: {
  items: Item[]; layout: Layout; chart: ChartType; range: Range; edit?: boolean; onRemove?: (i: Item) => void;
}) {
  const live = useLiveRows(items);
  if (layout === "chart") {
    return <div className="space-y-[13px] pt-[13px]">{live.map((i) => <WatchChartCard key={`${i.exchange}:${i.instrument_id}`} r={chartRow(i)} type={chart} range={range} />)}</div>;
  }
  if (layout === "grid") {
    return (
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 pt-[13px]">
        {live.map((i) => (
          <div key={`${i.exchange}:${i.instrument_id}`} className="relative rounded-[16px] border border-[#e3e3e3] dark:border-[#2e2e2e] px-[14px] py-[13px] transition-colors hover:border-[#cfcfcf] dark:hover:border-[#4a4a4a]">
            <Link to={linkOf(i)} className="block active:opacity-60">
              <div className="text-[15.5px] leading-[21px] truncate pr-5">{nameOf(i)}</div>
              <div className="text-[13px] text-[#444] dark:text-[#a3a3a3]">{i.exchange}</div>
              <div className="mt-3 text-[16.5px] font-medium"><Flash value={i.ltp}>{plain(i.ltp)}</Flash></div>
              <div className={`text-[13.5px] ${chgClass(i.change)}`}>{chg(i.change, i.pct)}</div>
            </Link>
            {edit && onRemove && <button aria-label={`Remove ${i.symbol}`} onClick={() => onRemove(i)} className="absolute top-3 right-3 h-7 w-7 grid place-items-center rounded-full bg-panel2"><X size={15} /></button>}
          </div>
        ))}
      </div>
    );
  }
  return <div className="pt-[13.5px]">{live.map((i) => <Row key={`${i.exchange}:${i.instrument_id}`} i={i} edit={!!edit} onRemove={onRemove} />)}</div>;
}

/* ---------------------------------------------------------------- Stock Scanners */
const SCANS: [Scan, string, string][] = [
  ["gainers", "Gainers", "Stocks that have risen the most today, by % change from the previous close."],
  ["losers", "Losers", "Stocks that have fallen the most today, by % change from the previous close."],
  ["active", "Most active", "Stocks with the highest traded value (volume × price) today."],
];
const UNIVERSES: [Universe, string][] = [["nifty50", "NIFTY 50"], ["top200", "Top 200"]];

function Scanners({ layout, setLayout, chart, setChart, range, setRange }: {
  layout: Layout; setLayout: (l: Layout) => void; chart: ChartType; setChart: (c: ChartType) => void; range: Range; setRange: (r: Range) => void;
}) {
  const [scan, setScan] = useState<Scan>("gainers");
  const [universe, setUniverse] = usePref<Universe>(KEY.universe, "nifty50", ["nifty50", "top200"]);
  const [data, setData] = useState<{ key: string; items: Item[] } | null>(null);
  const [error, setError] = useState("");
  const [info, setInfo] = useState(false);
  const [uOpen, setUOpen] = useState(false);
  const key = `${scan}:${universe}`;
  useEffect(() => {
    let stop = false;
    const load = () => api<{ items: Item[] }>(`/api/market/scanner/${scan}?universe=${universe}`)
      .then((d) => { if (!stop) { setData({ key, items: d.items }); setError(""); } })
      .catch((e) => { if (!stop) setError((e as Error).message); });
    load();
    const t = setInterval(load, 20000);
    return () => { stop = true; clearInterval(t); };
  }, [scan, universe, key]);
  const items = data?.key === key ? data.items : null;
  const about = SCANS.find((s) => s[0] === scan)!;
  return (
    <>
      <div className="mt-0 h-[54px] pt-[7px] border-b border-[#e3e3e3] dark:border-[#2e2e2e]">
        <div role="tablist" className="h-full flex gap-[24.5px] overflow-x-auto no-scrollbar px-4">
          {SCANS.map(([v, label]) => (
            <button key={v} role="tab" aria-selected={scan === v} onClick={() => (scan === v ? setInfo(true) : setScan(v))}
                    className={`relative shrink-0 h-full flex items-center whitespace-nowrap text-[16.5px] ${scan === v ? "text-ink font-medium" : "text-[#555] dark:text-[#8a8a8a]"}`}>
              {label}{scan === v && <Info size={14.5} strokeWidth={1.9} className="ml-[10px]" aria-label="About this scanner" />}
              {scan === v && <span className="absolute bottom-0 left-0 right-0 h-[2.5px] rounded-full bg-ink" />}
            </button>
          ))}
        </div>
      </div>
      <div className="px-4 pt-[12px] flex items-center gap-[8px] overflow-x-auto no-scrollbar">
        <LayoutSwitch layout={layout} setLayout={setLayout} />
        {layout === "chart" && <ChartControls type={chart} setType={setChart} range={range} setRange={setRange} />}
        <div className={`shrink-0 ${layout === "chart" ? "-ml-[7px]" : ""} h-[33px] rounded-full border border-[#dedede] dark:border-[#2e2e2e] flex items-center pl-[16px] pr-[11.75px] text-[12.5px] font-medium text-ink`}>
          <Menu label="Stocks from" open={uOpen} setOpen={setUOpen} value={universe} onPick={setUniverse} options={UNIVERSES} align="right">
            {UNIVERSES.find((u) => u[0] === universe)![1]}<ChevronDown size={13} strokeWidth={2} className="ml-[9.75px]" />
          </Menu>
        </div>
      </div>
      <div className="px-4">
        {error && !items ? <div className="mt-4 rounded-2xl bg-sellbg/60 px-4 py-3 text-[14px] text-sell">{error}</div>
          : !items ? <Skeleton rows={6} />
            : items.length === 0 ? <div className="py-16 text-center text-[15px] text-muted">No stock in {UNIVERSES.find((u) => u[0] === universe)![1]} is {scan === "losers" ? "down" : scan === "gainers" ? "up" : "trading"} today yet.</div>
              : <Items items={items} layout={layout} chart={chart} range={range} />}
      </div>
      <Sheet open={info} onClose={() => setInfo(false)} label={about[1]}>
        <div className="px-6 pt-2 pb-7">
          <div className="text-[20px] font-medium">{about[1]}</div>
          <p className="mt-2 text-[15px] leading-[22px] text-[#444] dark:text-[#bdbdbd]">{about[2]} From {UNIVERSES.find((u) => u[0] === universe)![1]}, refreshed every 20 seconds.</p>
        </div>
      </Sheet>
    </>
  );
}

/* ---------------------------------------------------------------- Recently viewed */
function Recent({ layout, setLayout, chart, setChart, range, setRange }: {
  layout: Layout; setLayout: (l: Layout) => void; chart: ChartType; setChart: (c: ChartType) => void; range: Range; setRange: (r: Range) => void;
}) {
  const recent = useMemo(() => readRecent(), []);
  const [items, setItems] = useState<Item[] | null>(null);
  useEffect(() => {
    if (!recent.length) return;
    const q = recent.map((r) => `${r.exchange}:${r.symbol}`).join(",");
    const load = () => api<{ items: Item[] }>(`/api/market/recent?items=${encodeURIComponent(q)}`).then((d) => setItems(d.items)).catch(() => setItems((c) => c ?? []));
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [recent]);
  return (
    <>
      <div className="px-4 pt-[21.5px] flex items-center gap-[8px]">
        <LayoutSwitch layout={layout} setLayout={setLayout} />
        {layout === "chart" && <ChartControls type={chart} setType={setChart} range={range} setRange={setRange} />}
      </div>
      <div className="px-4">
        {!recent.length ? <EmptyState art={<ChartArt />} title="Nothing viewed yet" text="Stocks you open appear here." />
          : !items ? <Skeleton rows={6} /> : <Items items={items} layout={layout} chart={chart} range={range} />}
      </div>
    </>
  );
}

/* ---------------------------------------------------------------- page */
const SORTS: [Sort, string][] = [["default", "As added"], ["name", "Name (A–Z)"], ["ltp", "Price (high to low)"], ["pct_desc", "% change (high to low)"], ["pct_asc", "% change (low to high)"]];

export default function WatchlistPage() {
  const [lists, setLists] = useState<WList[] | null>(null);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [mode, setMode] = usePref<Mode>(KEY.mode, "lists", ["lists", "scanners", "recent"]);
  const [layout, setLayout] = usePref<Layout>(KEY.layout, "list", ["list", "chart", "grid"]);
  const [chart, setChart] = usePref<ChartType>(KEY.chart, "area", ["area", "candle"]);
  const [range, setRange] = usePref<Range>(KEY.range, "1D", ["1D", "1W", "1M"]);
  const [sort, setSort] = usePref<Sort>(KEY.sort, "default", ["default", "name", "ltp", "pct_desc", "pct_asc"]);
  const [edit, setEdit] = useState(false);
  const [menu, setMenu] = useState(false);
  const [sheet, setSheet] = useState<"" | "sort" | "settings" | "create">("");
  const [newName, setNewName] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const chips = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    api<WList[]>("/api/watchlists").then((l) => {
      setLists(l);
      setActiveId((cur) => (cur && l.some((x) => x.id === cur) ? cur : l[0]?.id ?? null));
    }).catch((e) => setError(e.message));
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menu]);
  // keep the chosen chip in view (Recently viewed sits off the right edge on a phone)
  useEffect(() => {
    const el = chips.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (el && chips.current) chips.current.scrollTo?.({ left: Math.max(0, el.offsetLeft + el.offsetWidth - chips.current.clientWidth + 1), behavior: "smooth" });
  }, [mode]);

  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try { await fn(); load(); } catch (e) { setError((e as Error).message); }
  };
  const active = lists?.find((l) => l.id === activeId);
  const create = () => {
    if (!newName.trim()) return;
    run(async () => {
      const w = await api<WList>("/api/watchlists", { method: "POST", json: { name: newName.trim() } });
      setActiveId(w.id); setNewName(""); setSheet("");
    });
  };
  const addStock = () => openSearch({
    placeholder: `Search & add to ${active?.name ?? "watchlist"}`,
    onPick: (h) => run(() => api(`/api/watchlists/${activeId}/items`, { method: "POST", json: { symbol: h.symbol, exchange: h.exchange } })),
  });
  const remove = (i: Item) => run(() => api(`/api/watchlists/${active!.id}/items/${i.instrument_id}`, { method: "DELETE" }));
  const rows = useMemo(() => sorted(active?.items ?? [], sort), [active, sort]);

  return (
    <div className="lg:max-w-[820px]">
      <h1 className="px-4 lg:px-0 pt-[14px] lg:pt-2 font-serif font-medium text-[29px] lg:text-[32px] leading-[36px] tracking-[-0.01em] text-ink">Watchlist</h1>
      <div ref={chips} className="mt-[18px] flex gap-[8px] overflow-x-auto no-scrollbar px-3 lg:px-0">
        <ChipBtn on={mode === "lists"} onClick={() => setMode("lists")}>My Lists</ChipBtn>
        <ChipBtn on={mode === "scanners"} onClick={() => setMode("scanners")}>Stock Scanners</ChipBtn>
        <ChipBtn on={mode === "recent"} onClick={() => setMode("recent")}>Recently viewed</ChipBtn>
      </div>

      {mode === "scanners" && <Scanners layout={layout} setLayout={setLayout} chart={chart} setChart={setChart} range={range} setRange={setRange} />}
      {mode === "recent" && <Recent layout={layout} setLayout={setLayout} chart={chart} setChart={setChart} range={range} setRange={setRange} />}
      {mode === "lists" && (
        <>
          {/* list tabs (the open one has ⋮), + new list, settings */}
          <div className="h-[56.5px] pt-[8px] flex items-stretch border-b border-[#e3e3e3] dark:border-[#2e2e2e]">
            <div role="tablist" className="flex-1 min-w-0 flex gap-[26px] overflow-x-auto no-scrollbar pl-4 lg:pl-0">
              {(lists ?? []).map((l) => {
                const on = l.id === activeId;
                return (
                  <div key={l.id} className="relative shrink-0 flex items-center">
                    <button role="tab" aria-selected={on} onClick={() => { setActiveId(l.id); setEdit(false); }}
                            className={`h-full flex items-center whitespace-nowrap text-[16.5px] ${on ? "text-ink font-medium" : "text-[#555] dark:text-[#8a8a8a]"}`}>{l.name}</button>
                    {on && (
                      <div ref={menuRef} className="relative h-full flex items-center">
                        <button aria-label="List options" className="ml-[9px] h-[30px] w-[22px] grid place-items-center" onClick={() => setMenu(!menu)}><Dots /></button>
                        {menu && (
                          <div className="absolute left-0 top-[42px] z-40 w-52 rounded-[16px] bg-pop shadow-float p-1.5 animate-fade">
                            <button className="w-full text-left px-3 h-[40px] rounded-[11px] text-[15px] hover:bg-soft active:bg-soft" onClick={() => { setEdit(!edit); setMenu(false); }}>{edit ? "Done editing" : "Edit stocks"}</button>
                            {lists && lists.length > 1 && (
                              <button className="w-full text-left px-3 h-[40px] rounded-[11px] text-[15px] text-sell hover:bg-soft active:bg-soft"
                                      onClick={() => { setMenu(false); if (window.confirm(`Delete "${l.name}"?`)) run(() => api(`/api/watchlists/${l.id}`, { method: "DELETE" })); }}>Delete list</button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                    {on && <span className="absolute bottom-0 left-0 right-0 h-[2.5px] rounded-full bg-ink" />}
                  </div>
                );
              })}
            </div>
            <div className="shrink-0 flex items-start gap-[8px] pt-[8px] pl-3">
              <button aria-label="New list" onClick={() => setSheet("create")} className="h-[32.5px] w-[32.5px] rounded-full bg-[#e2e2e2] dark:bg-[#333333] grid place-items-center press"><Plus size={20} strokeWidth={1.7} /></button>
              <button aria-label="Watchlist settings" onClick={() => setSheet("settings")} className="h-[32.5px] w-[40px] lg:w-[32.5px] rounded-l-full lg:rounded-full bg-[#e2e2e2] dark:bg-[#333333] grid place-items-center pl-[3px] lg:pl-0 press"><Settings size={22.5} strokeWidth={1.6} /></button>
            </div>
          </div>
          {error && <div role="alert" className="mx-4 lg:mx-0 mt-3 rounded-2xl bg-sellbg/60 px-4 py-3 text-[14px] lg:text-[15px] text-sell">{error}</div>}
          <div className="px-4 lg:px-0 pt-[13px] flex items-center gap-[8px]">
            <LayoutSwitch layout={layout} setLayout={setLayout} />
            {layout === "chart" && <ChartControls type={chart} setType={setChart} range={range} setRange={setRange} />}
            <div className="flex-1" />
            {edit && <button className="text-[15px] font-medium" onClick={() => setEdit(false)}>Done</button>}
          </div>
          <div className="px-4 lg:px-0">
            {lists === null ? <Skeleton rows={6} /> : !active ? null : active.items.length === 0 ? (
              <EmptyState art={<ChartArt />} title={`${active.name} is empty`} text="Search and add stocks to follow them here."
                          action={<button className="btn-pill" onClick={addStock}>Search &amp; Add</button>} />
            ) : (
              <>
                {!active.prices_available && <div className="text-[13px] lg:text-[14px] text-[#b26a00] dark:text-[#e0a24a] pt-3">Prices are unavailable right now.</div>}
                <Items items={rows} layout={layout} chart={chart} range={range} edit={edit} onRemove={remove} />
              </>
            )}
          </div>
          <div className="h-[72px]" />
          {/* floating Sort · Search & Add */}
          <div className="fixed left-1/2 -translate-x-1/2 bottom-[calc(82px+env(safe-area-inset-bottom))] lg:bottom-8 lg:left-[calc(50%+124px)] z-30">
            <div className="h-[40px] flex items-center rounded-full bg-[#f4f4f4]/95 dark:bg-[#262626]/95 backdrop-blur shadow-[0_2px_10px_rgba(0,0,0,0.08)] pl-[4px] pr-[3.5px]">
              <button aria-label="Sort" onClick={() => setSheet("sort")} className={`h-[32px] w-[32px] grid place-items-center rounded-full ${sort !== "default" ? "text-brand" : ""}`}><Filter size={18} strokeWidth={1.7} /></button>
              <span className="ml-[4.5px] mr-[12px] w-px h-[22px] bg-[#d9d9d9] dark:bg-[#3a3a3a]" />
              <button onClick={addStock} className="h-[32.5px] flex items-center gap-[9px] rounded-full bg-[#e6e6e6] dark:bg-[#383838] pl-[12.5px] pr-[13px] text-[14px] text-[#444] dark:text-[#bdbdbd] whitespace-nowrap press"><Search size={16} strokeWidth={1.8} />Search &amp; Add</button>
            </div>
          </div>
        </>
      )}

      <Sheet open={sheet === "sort"} onClose={() => setSheet("")} label="Sort">
        <div className="px-5 pt-2 pb-6">
          <div className="text-[20px] font-medium mb-2">Sort by</div>
          {SORTS.map(([v, l]) => (
            <button key={v} onClick={() => { setSort(v); setSheet(""); }} className="w-full h-[50px] flex items-center justify-between text-[16px] border-b border-line last:border-0">
              {l}{sort === v && <Check size={19} />}
            </button>
          ))}
        </div>
      </Sheet>
      <Sheet open={sheet === "create"} onClose={() => setSheet("")} label="New list">
        <form onSubmit={(e) => { e.preventDefault(); create(); }} className="px-5 pt-2 pb-6">
          <div className="text-[20px] font-medium mb-4">New watchlist</div>
          <input autoFocus className="input !rounded-full" placeholder="List name" value={newName} maxLength={60} onChange={(e) => setNewName(e.target.value)} />
          <button className="btn-pill w-full mt-4" disabled={!newName.trim()}>Create</button>
        </form>
      </Sheet>
      <Sheet open={sheet === "settings"} onClose={() => setSheet("")} label="Watchlist settings">
        <div className="px-5 pt-2 pb-6">
          <div className="text-[20px] font-medium mb-2">Your watchlists</div>
          {(lists ?? []).map((l) => (
            <div key={l.id} className="h-[54px] flex items-center gap-3 border-b border-line last:border-0">
              <button className="flex-1 min-w-0 text-left text-[16px] truncate" onClick={() => { setActiveId(l.id); setSheet(""); }}>{l.name} <span className="text-[13.5px] text-muted">· {l.items.length} stocks</span></button>
              {l.id === activeId && <Check size={18} />}
              {lists && lists.length > 1 && <button aria-label={`Delete ${l.name}`} className="h-9 w-9 grid place-items-center rounded-full text-sell hover:bg-sellbg/50"
                                                    onClick={() => { if (window.confirm(`Delete "${l.name}"?`)) run(() => api(`/api/watchlists/${l.id}`, { method: "DELETE" })); }}><Trash2 size={17} /></button>}
            </div>
          ))}
          <button className="btn-pill w-full mt-4" onClick={() => setSheet("create")}>New watchlist</button>
        </div>
      </Sheet>
    </div>
  );
}
