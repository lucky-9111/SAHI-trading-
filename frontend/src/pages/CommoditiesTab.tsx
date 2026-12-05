import { ArrowDownRight, ArrowRight, ArrowUpRight, CalendarDays, Check, ChevronRight, Link2, Zap } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import SessionChart, { type SessionPoint } from "../charts/SessionChart";
import { CommodityIcon } from "../components/art";
import { Flash, Sheet, Skeleton } from "../components/ui";
import { useLiveRows } from "../utils/liveSocket";
import { displayName } from "../utils/names";
import { usePolled } from "../utils/usePolled";

/*
 * Home > Commodities, laid out like the SAHI app's tab (measured from its screens at 2x on a 360 px wide phone):
 * Top Traded Commodity · the first commodity's chart (Price / OI / Change in OI / ATM Straddle) with its option chain and scalper ·
 * Live Market Trends · Commodity Scalper · Commodity Categories · Top Traded Commodity Futures · Commodity Option Chain.
 */

interface Row {
  symbol: string; exchange: string; feed_exchange?: string; token?: string; instrument_id?: number; contract?: string; expiry?: string | null;
  lot_size?: number; ltp: string | null; prev_close: string | null; change: string | null; pct: string | null; volume?: number | null;
}
interface Trend extends Row { key: string; kind: "index" | "commodity"; trend: string }
interface Category extends Row { key: string; label: string; members: Row[] }
/** A Commodity Scalper / Option Chain card: our underlying, its exchange (MCX, or NCOM for NSE commodities), the venue it names. */
interface Deriv { symbol: string; exchange: string; venue: string }
interface Home {
  market_open: boolean; top: Row[]; trends: Trend[]; trends_all: Trend[]; categories: Category[]; futures: Row[];
  scalper: Deriv[]; option_chain: Deriv[];
}
interface ChartData { kind: string; points: SessionPoint[]; session_start: number | null; prev_close: number | null; exchange: string; token: string | null }

// the SAHI app's colours on this tab: pure black names and prices, a darker grey for "MCX", its deeper red and green
const INK = "text-black dark:text-ink";
const SUB = "text-[#4f4f4f] dark:text-muted";
const MUTED = "text-[#5c5c5c] dark:text-muted";
const tone = (v: string | number | null | undefined) => {
  const n = Number(v);
  return v == null || v === "" || Number.isNaN(n) || n === 0 ? INK : n > 0 ? "text-[#12855b] dark:text-up" : "text-[#c0343c] dark:text-down";
};
/** 7725.00: the SAHI app prints commodity prices without thousands separators. */
const plain = (v: string | number | null | undefined) => (v == null || v === "" ? "—" : Number(v).toFixed(2));
const change = (c: string | null, p: string | null) =>
  c == null || p == null ? "—" : `${Number(c) > 0 ? "+" : ""}${Number(c).toFixed(2)} (${Math.abs(Number(p)).toFixed(2)}%)`;
const page = (symbol: string, exchange = "MCX") => `/trade?symbol=${encodeURIComponent(symbol)}&exchange=${exchange}`;
const futureName = (r: Row) => {
  if (!r.expiry) return displayName(r.symbol);
  const d = new Date(`${r.expiry}T00:00:00`);
  return `${displayName(r.symbol)} ${d.getDate()} ${d.toLocaleDateString("en-IN", { month: "short" })} Fut`;
};

const Divider = () => <div className="h-px bg-[#e4e4e4] dark:bg-line" />;
const Title = ({ children }: { children: ReactNode }) => <h2 className={`text-[16.6px] lg:text-[20px] font-medium leading-[24px] ${INK}`}>{children}</h2>;
const ViewAllLink = ({ onClick, label = "View all" }: { onClick: () => void; label?: string }) => (
  <button onClick={onClick} className={`text-[12.9px] ${INK} underline underline-offset-[3px] decoration-[1px] press`}>{label}</button>
);

/* ---------------------------------------------------------------- rows */
function CommodityRow({ r, name, to, gap = 5 }: { r: Row; name: string; to: string; gap?: number }) {
  return (
    <Link to={to} className="row-hl flex items-center h-[69px] border-b border-[#e4e4e4] dark:border-line last:border-0 active:opacity-60">
      <span className="w-[48px] shrink-0 pl-[2px]"><CommodityIcon name={r.symbol} size={31} /></span>
      <span className="flex-1 min-w-0">
        <span className={`block text-[16.4px] leading-[20px] truncate ${INK}`}>{name}</span>
        <span className={`block text-[12px] leading-[18px] ${SUB}`} style={{ marginTop: gap }}>{r.exchange === "NCOM" ? "NSE" : "MCX"}</span>
      </span>
      <span className="shrink-0 pl-3 text-right">
        <span className={`block text-[15.6px] leading-[20px] font-[560] ${INK}`}><Flash value={r.ltp}>{plain(r.ltp)}</Flash></span>
        <span className={`block text-[13.5px] leading-[18px] whitespace-nowrap ${tone(r.change)}`} style={{ marginTop: gap }}>{change(r.change, r.pct)}</span>
      </span>
    </Link>
  );
}

function ExpiryButton({ onClick }: { onClick: () => void }) {
  return (
    <button onClick={onClick} className={`h-[23px] rounded-full border border-[#d4d4d4] dark:border-line pl-[8px] pr-[7px] flex items-center gap-[5px] text-[13px] ${INK} press`}>
      Expiry<CalendarDays size={13} strokeWidth={1.7} />
    </button>
  );
}

const EXPIRIES = ["Current month", "Next month", "Far month"];
function ExpirySheet({ open, onClose, value, onChange, allowAll }: {
  open: boolean; onClose: () => void; value: number | null; onChange: (v: number | null) => void; allowAll?: boolean;
}) {
  const items: [number | null, string][] = [...(allowAll ? [[null, "All expiries"] as [null, string]] : []), ...EXPIRIES.map((l, i) => [i, l] as [number, string])];
  return (
    <Sheet open={open} onClose={onClose} label="Expiry">
      <div className="px-5 pb-6">
        <div className={`text-[18px] font-medium pt-2 pb-3 ${INK}`}>Expiry</div>
        {items.map(([v, l]) => (
          <button key={l} onClick={() => { onChange(v); onClose(); }} className="w-full flex items-center justify-between py-[14px] border-b border-line last:border-0 text-[16px] press">
            <span className={INK}>{l}</span>{value === v && <Check size={18} />}
          </button>
        ))}
      </div>
    </Sheet>
  );
}

/* ---------------------------------------------------------------- chart section */
type Kind = "price" | "oi" | "oi_change" | "straddle";
const KINDS: [Kind, string][] = [["price", "Price"], ["oi", "OI"], ["oi_change", "Change in OI"], ["straddle", "ATM Straddle"]];

type TrendName = "Strong uptrend" | "Uptrend" | "Sideways" | "Downtrend" | "Strong downtrend";
/** The short-term trend of a session (5-minute closes over the last 30 minutes) and since when it has held. One-candle blips do not
 *  change it, so a single spike does not restart the "since" time. */
export function momentum(pts: SessionPoint[]): { label: TrendName; since: number } | null {
  if (pts.length < 3) return null;
  const N = 6, A = 0.25, B = 0.75;
  const lab = pts.map((p, i): TrendName => {
    const b = pts[Math.max(0, i - N)].v;
    const r = b ? ((p.v - b) / b) * 100 : 0;
    return r >= B ? "Strong uptrend" : r >= A ? "Uptrend" : r <= -B ? "Strong downtrend" : r <= -A ? "Downtrend" : "Sideways";
  });
  let cur = lab[0], since = pts[0].t;
  for (let i = 1; i < lab.length - 1; i++) {
    if (lab[i] !== cur && lab[i + 1] === lab[i]) { cur = lab[i]; since = pts[i].t; }
  }
  if (cur === "Sideways") {   // a range starts again after its last sharp candle (one 5-minute move of 0.3% or more)
    for (let i = pts.length - 1; i > 0; i--) {
      const a = pts[i - 1].v;
      if (a && Math.abs(pts[i].v - a) / a >= 0.003) { if (pts[i - 1].t > since) since = pts[i - 1].t; break; }
    }
  }
  return { label: cur, since };
}

function TrendPill({ trend, to }: { trend: { label: TrendName; since: number } | null; to: string }) {
  const up = !!trend && /up/i.test(trend.label), down = !!trend && /down/i.test(trend.label);
  const Icon = up ? ArrowUpRight : down ? ArrowDownRight : ArrowRight;
  const d = trend ? new Date(trend.since * 1000) : null;
  const since = d ? `${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC" })}, ${String(d.getUTCDate()).padStart(2, "0")} ${d.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" })}` : "";
  return (
    <Link to={to} className="shrink-0 mt-[2.5px] h-[47px] w-[169px] rounded-full border border-[#dadada] dark:border-line flex items-center pl-[9px] pr-[10px] press">
      <Icon size={17} strokeWidth={1.7} className={up ? "text-[#12855b]" : down ? "text-[#c0343c]" : INK} />
      <span className="ml-[8px] flex-1 min-w-0 leading-none pt-[3px]">
        <span className={`block text-[12.5px] font-[480] ${INK}`}>{trend?.label ?? "—"}</span>
        <span className={`flex items-center mt-[2.5px] text-[10.2px] whitespace-nowrap ${MUTED}`}>{trend ? `Since ${since}` : " "}
          <ChevronRight size={14} strokeWidth={1.8} className={`${INK} shrink-0 ml-[3px]`} /></span>
      </span>
    </Link>
  );
}

function ChartSection({ r }: { r: Row }) {
  const [kind, setKind] = useState<Kind>("price");
  const chart = usePolled<ChartData>(`/api/market/commodity/${r.symbol}/chart?kind=${kind}`, kind === "price" ? 60000 : 120000);
  const price = usePolled<ChartData>(`/api/market/commodity/${r.symbol}/chart?kind=price`, 60000);  // the trend follows the price
  const trend = useMemo(() => momentum(price.data?.points ?? []), [price.data]);
  const data = chart.data && chart.data.points.length && chart.data.kind === kind ? chart.data : null;
  const fmtBig = kind === "oi" || kind === "oi_change" ? (v: number) => compact(v) : undefined;
  return (
    <section className="pt-[25px] pb-[32.5px] px-4 lg:px-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 pt-[1px]">
          <Link to={page(r.symbol)} className={`text-[17px] leading-[22px] underline underline-offset-[1.5px] decoration-[1px] ${INK}`}>{displayName(r.symbol)}</Link>
          <div className="mt-0 flex items-baseline gap-[6px] whitespace-nowrap">
            <span className={`text-[16.5px] leading-[20px] font-medium ${INK}`}><Flash value={r.ltp}>{plain(r.ltp)}</Flash></span>
            <span className={`text-[12px] ${tone(r.change)}`}>({r.pct != null ? Math.abs(Number(r.pct)).toFixed(2) : "—"}%)</span>
            <span className={`text-[13px] ml-[2px] ${INK}`}>MCX</span>
          </div>
          <div className={`mt-[1.5px] text-[12.5px] ${MUTED}`}>Day’s analysis</div>
        </div>
        <TrendPill trend={trend} to={page(r.symbol)} />
      </div>
      <div className="flex gap-[8.5px] overflow-x-auto no-scrollbar mt-[10px] -mr-4 pr-4 lg:mr-0 lg:pr-0">
        {KINDS.map(([k, label]) => (
          <button key={k} onClick={() => setKind(k)}
                  className={`shrink-0 h-[31.5px] min-w-[55.5px] justify-center rounded-full px-[16px] flex items-center gap-[5.5px] text-[14.5px] press ${kind === k
                    ? `border-[1.5px] border-black dark:border-ink ${INK}` : `border border-[#d9d9d9] dark:border-line ${MUTED}`}`}>
            {label}{kind === k && <Check size={15.5} strokeWidth={1.7} />}
          </button>
        ))}
      </div>
      <div className="mt-[5px] -mr-2 lg:mr-0">
        {data ? (
          <SessionChart points={data.points} sessionStart={data.session_start} reference={data.prev_close} format={fmtBig}
                        live={kind === "price" ? { exchange: data.exchange, token: data.token } : undefined} />
        ) : chart.error && !chart.data ? <div className="h-[274px] grid place-items-center text-[14px] text-muted text-center px-6">Chart unavailable: {chart.error}</div>
          : <div className="skeleton w-full h-[274px] rounded-xl" />}
      </div>
      <div className={`mt-[15.5px] text-[14.4px] ${MUTED}`}>Trade index options</div>
      <div className="grid grid-cols-2 gap-[12px] mt-[14.5px]">
        <Link to={`${page(r.symbol)}&view=options`} className="h-[47px] rounded-full bg-[#e3e3e3] dark:bg-panel2 flex items-center pl-[17px] gap-[10px] press">
          <span className="h-[25px] w-[25px] rounded-[6px] bg-[#62002f] grid place-items-center shrink-0"><Link2 size={15} strokeWidth={2} color="#fff" className="-rotate-45" /></span>
          <span className={`text-[14.1px] ${INK}`}>Option Chain</span>
        </Link>
        <Link to={`/scalper?symbol=${encodeURIComponent(r.symbol)}`} className="h-[47px] rounded-full bg-[#e3e3e3] dark:bg-panel2 flex items-center pl-[17px] gap-[10px] press">
          <span className="h-[25px] w-[25px] rounded-[6px] bg-[#62002f] grid place-items-center shrink-0"><Zap size={14} strokeWidth={2} color="#fff" /></span>
          <span className={`text-[11.7px] ${INK}`}>Options Scalper</span>
        </Link>
      </div>
    </section>
  );
}

/** 19745 -> 19.7K, 1250000 -> 12.5L (open interest on the axis). */
function compact(v: number): string {
  const a = Math.abs(v), s = v < 0 ? "-" : "";
  if (a >= 1e7) return `${s}${(a / 1e7).toFixed(1)}Cr`;
  if (a >= 1e5) return `${s}${(a / 1e5).toFixed(1)}L`;
  if (a >= 1e4) return `${s}${(a / 1e3).toFixed(1)}K`;
  return `${s}${Math.round(a)}`;
}

/* ---------------------------------------------------------------- live market trends */
function TrendArrow({ trend, size = 19 }: { trend: string; size?: number }) {
  const up = /up/i.test(trend), strong = trend.startsWith("Strong");
  const c = up ? "#12855b" : "#c0343c";
  // a curved stem with one chevron head (Uptrend / Downtrend) or two (Strong ...), rising or falling to the right
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden
      style={up ? undefined : { transform: "scaleY(-1)" }}>
      <path d="M4 19.5Q11.5 17.5 17 6" /><path d="M11.5 7.5 17.5 5.5 19.5 11.5" />
      {strong && <path d="M8.5 11.5 14.5 9.5 16.5 15.5" />}
    </svg>
  );
}

function TrendTile({ t, open }: { t: Trend; open: boolean }) {
  const name = t.kind === "index" ? t.key : displayName(t.symbol);
  const to = t.kind === "index" ? (t.key === "SENSEX" ? "/trade?symbol=SENSEX&exchange=BSE" : `/trade?symbol=${t.key === "NIFTY50" ? "NIFTY" : t.key}&exchange=NSE`) : page(t.symbol);
  const pct = Number(t.pct);
  return (
    <Link to={to} className="relative min-h-[75px] rounded-[12px] border border-[#e0e0e0] dark:border-line pl-[15px] pr-[18px] pt-[10.5px] pb-[10px] press">
      <div className={`text-[13.8px] leading-[17px] font-medium ${INK}`}>{name}</div>
      <div className={`mt-[4.5px] text-[11.2px] leading-[14px] font-medium ${INK}`}>{t.pct != null ? `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%` : "—"}</div>
      {open && t.trend !== "Sideways" && <span className="absolute right-[4px] top-[9px]"><TrendArrow trend={t.trend} size={15} /></span>}
    </Link>
  );
}

function TrendsSection({ trends, all, open }: { trends: Trend[]; all: Trend[]; open: boolean }) {
  const [more, setMore] = useState(false);
  const grid = (list: Trend[]) => <div className="grid grid-cols-3 gap-x-[5px] gap-y-[4.5px]">{list.map((t) => <TrendTile key={t.key} t={t} open={open} />)}</div>;
  return (
    <section className="pt-[21.5px] pb-[29.5px] px-4 lg:px-0">
      <div className="flex items-center justify-between">
        <div>
          <Title>Live Market Trends</Title>
          <div className={`mt-[2px] inline-flex items-center h-[22.5px] rounded-full bg-[#efefef] dark:bg-panel2 pl-[9px] pr-[10px] gap-[8px] text-[12.4px] ${MUTED}`}>
            <span className={`h-[6px] w-[6px] rounded-full ${open ? "bg-[#12855b] animate-pulse" : "bg-[#555] dark:bg-muted"}`} />{open ? "Market is open" : "Market is closed"}
          </div>
        </div>
        <span className="pr-[8px] pt-[3px]"><ViewAllLink onClick={() => setMore(true)} /></span>
      </div>
      <div className="mt-[13px]">{grid(trends)}</div>
      <Legend />
      <Sheet open={more} onClose={() => setMore(false)} label="Live Market Trends">
        <div className="px-4 pb-7">
          <div className={`text-[18px] font-medium pt-2 pb-4 ${INK}`}>Live Market Trends</div>
          {grid(all)}
          <Legend />
        </div>
      </Sheet>
    </section>
  );
}

function Legend() {
  const item = (t: string, right?: boolean) => (
    <span className={`flex items-center h-[19px] gap-[6px] ${right ? "justify-end" : "-ml-[1.5px]"}`}><TrendArrow trend={t} /><span className="text-[12px] leading-[16px] text-[#4d4d4d] dark:text-ink">{t}</span></span>
  );
  return (
    <div className="mt-[15.5px] grid grid-cols-2 gap-y-[5px]">
      {item("Strong uptrend")}{item("Strong downtrend", true)}{item("Uptrend")}{item("Downtrend", true)}
    </div>
  );
}

/* ---------------------------------------------------------------- cards: scalper / option chain */
function CardGrid({ title, items, to }: { title: string; items: Deriv[]; to: (d: Deriv) => string }) {
  return (
    <section className="pt-[20.5px] pb-[47.5px]">
      <div className="px-4 lg:px-0"><Title>{title}</Title></div>
      <div className="mt-[14.5px] px-[12px] lg:px-0 grid grid-cols-2 gap-x-[8.5px] gap-y-[13px]">
        {items.map((c) => (
          <Link key={c.symbol} to={to(c)} className="h-[55px] rounded-[12px] border border-[#dedede] dark:border-line pl-[16.5px] pr-3 pt-[3px] flex flex-col justify-center press hover:border-[#cfcfcf]">
            <span className={`text-[14.8px] leading-[16px] font-medium truncate ${INK}`}>{displayName(c.symbol)}</span>
            <span className="text-[12px] leading-[16px] text-[#444] dark:text-muted">{c.venue}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- categories */
function CategoriesSection({ cats }: { cats: Category[] }) {
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<Category | null>(null);
  const live = useLiveRows(open?.members ?? []);
  const shown = all ? cats : cats.slice(0, 8);
  return (
    <section className="pt-[23.5px] pb-[40.5px] px-4 lg:px-0">
      <div className="flex items-center justify-between">
        <Title>Commodity Categories</Title>
        {cats.length > 8 && <span className="pr-[8px]"><ViewAllLink onClick={() => setAll(!all)} label={all ? "Show less" : "View all"} /></span>}
      </div>
      <div className="mt-[23.5px] -mx-[4px] grid grid-cols-4 gap-y-[23.5px]">
        {shown.map((c) => (
          <button key={c.key} onClick={() => setOpen(c)} className="flex flex-col items-center min-w-0 press">
            <CommodityIcon name={c.symbol} size={42} />
            <span className={`mt-[6.5px] w-full px-[4.5px] text-center text-[14.5px] leading-[19px] font-medium truncate ${INK}`}>{c.label}</span>
            <span className={`text-[13.7px] leading-[17px] ${tone(c.pct)}`}>{c.pct != null ? `${Number(c.pct) > 0 ? "+" : ""}${Number(c.pct).toFixed(2)}%` : "—"}</span>
          </button>
        ))}
      </div>
      <Sheet open={!!open} onClose={() => setOpen(null)} label={open?.label}>
        <div className="px-4 pb-6">
          <div className={`text-[18px] font-medium pt-2 pb-1 ${INK}`}>{open?.label}</div>
          {live.map((r) => <CommodityRow key={r.symbol} r={r} name={displayName(r.symbol)} to={page(r.symbol)} />)}
        </div>
      </Sheet>
    </section>
  );
}

/* ---------------------------------------------------------------- the tab */
export default function CommoditiesTab() {
  const [expiry, setExpiry] = useState(0);
  const [futExpiry, setFutExpiry] = useState<number | null>(null);
  const [sheet, setSheet] = useState<"top" | "fut" | null>(null);
  const home = usePolled<Home>(`/api/market/commodity/home?expiry=${expiry}${futExpiry != null ? `&fut_expiry=${futExpiry}` : ""}`, 15000);
  const d = home.data;
  const top = useLiveRows(d?.top ?? []);
  const futures = useLiveRows(d?.futures ?? []);
  const trends = useLiveRows(d?.trends ?? []);
  const cats = useLiveRows(d?.categories ?? []);

  if (home.error && !d) {
    return <div role="alert" className="mx-4 lg:mx-0 my-6 rounded-2xl bg-sellbg/60 px-4 py-3 text-[14px] lg:text-[15px] text-sell">Market data unavailable: {home.error}</div>;
  }
  if (!d) return <div className="px-4 lg:px-0 pt-6"><Skeleton rows={6} /></div>;
  return (
    <div>
      <section className="pt-[24px] pb-[31.5px] px-4 lg:px-0">
        <div className="flex items-center justify-between">
          <Title>Top Traded Commodity</Title>
          <ExpiryButton onClick={() => setSheet("top")} />
        </div>
        <div className="mt-[8px]">{top.map((r) => <CommodityRow key={r.symbol} r={r} name={displayName(r.symbol)} to={page(r.symbol)} />)}</div>
      </section>
      {top[0] && <><Divider /><ChartSection key={top[0].symbol} r={top[0]} /></>}
      <Divider />
      <TrendsSection trends={trends} all={d.trends_all} open={d.market_open} />
      <Divider />
      <CardGrid title="Commodity Scalper" items={d.scalper} to={(c) => `/scalper?symbol=${encodeURIComponent(c.symbol)}`} />
      <Divider />
      <CategoriesSection cats={cats} />
      <Divider />
      <section className="pt-[23px] pb-[32px] px-4 lg:px-0">
        <div className="flex items-center justify-between">
          <Title>Top Traded Commodity Futures</Title>
          <ExpiryButton onClick={() => setSheet("fut")} />
        </div>
        <div className="mt-[9px]">
          {futures.length ? futures.map((r) => (
            <CommodityRow key={r.contract} r={r} gap={6.5} name={futureName(r)} to={`${page(r.symbol, r.exchange)}&fut=${encodeURIComponent(r.contract ?? "")}`} />
          )) : <div className={`py-8 text-center text-[14.5px] ${MUTED}`}>No futures traded in this expiry yet.</div>}
        </div>
      </section>
      <Divider />
      <CardGrid title="Commodity Option Chain" items={d.option_chain} to={(c) => `${page(c.symbol, c.exchange)}&view=options`} />
      <Divider />
      <div className="h-[54px] lg:hidden" />
      <ExpirySheet open={sheet === "top"} onClose={() => setSheet(null)} value={expiry} onChange={(v) => setExpiry(v ?? 0)} />
      <ExpirySheet open={sheet === "fut"} onClose={() => setSheet(null)} value={futExpiry} onChange={setFutExpiry} allowAll />
    </div>
  );
}
