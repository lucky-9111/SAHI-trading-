/** Option-chain basket, built to the SAHI app's own screens (sizes, colours and wording measured from its screenshots at 2x):
 *  - the collapsed panel over the chain: strategy name, Max Loss / Max Profit / POP, payoff thumbnail, the funds banner and the
 *    Est. balance / Req margin / Charges footer with "Review basket (n)";
 *  - the basket sheet: Basket tab (Clear all, Same qty, one card per leg: Buy/Sell, expiry, LTP, Call/Put, strike and quantity
 *    steppers) and Analyse tab (View basket, Summary / Payoff graph, You pay, Margin reqd., Strategy Price, Greeks, Breakeven).
 *  Every margin number comes from the backend (/basket/margin: NSE SPAN hedged margin), recalculated on every change. */
import { Check, ChevronRight, CircleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { api } from "../services/api";
import { inr } from "../utils/format";
import { uuid } from "../utils/uuid";
import { lockPageScroll } from "./ui";

export type Kind = "CE" | "PE";
export interface BasketContract {
  symbol: string; exchange: string; lot_size: number; ltp: string | null; strike: string; kind: Kind; expiry: string;
}
export interface BasketItem { c: BasketContract; side: "BUY" | "SELL"; lots: number }
/** The contracts of one expiry, strike by strike (to step a leg's strike or move it to another expiry). */
export interface StrikeRow { strike: string; ce: Omit<BasketContract, "strike" | "kind" | "expiry"> | null; pe: Omit<BasketContract, "strike" | "kind" | "expiry"> | null }

interface MarginLeg {
  index: number; symbol: string; side: string; quantity: number; lots: number; ltp: string | null; individual_margin: string; charges: string;
  hedge: "HEDGED" | "PARTIAL" | "UNHEDGED" | "HEDGE" | "BUY"; hedge_label: string; covered_qty: number;
}
interface Payoff { max_profit: number | null; max_loss: number | null; breakevens: number[]; pop: number; expiry: string; mixed_expiry: boolean;
  curve: [number, number][]; spot: number; iv: number }
interface Greeks { delta: number; theta: number; gamma: number; vega: number; legs_without_iv: number }
export interface MarginResult {
  status: "OK" | "STALE" | "ESTIMATE" | "UNAVAILABLE"; source: string | null; error?: string; notes: string[]; computed_at: string;
  span_file: { available: boolean; date?: string; file?: string | null; stale?: boolean };
  legs: MarginLeg[]; available_balance: string;
  required_margin?: string; margin_without_hedge?: string; hedge_benefit?: string; span?: string; exposure?: string; premium?: string;
  charges?: string; margin_to_block?: string; funds_needed?: string; shortfall?: string; sufficient?: boolean; payoff?: Payoff | null;
  greeks?: Greeks | null;
}
interface PlaceResult { orders: { index: number; status: string; reject_reason: string | null; side: string; symbol: string }[];
  stopped: { index: number; symbol: string; error: string } | null; not_sent: string[] }

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const expiryLabel = (iso: string) => { const [, m, d] = iso.split("-").map(Number); return `${String(d).padStart(2, "0")} ${MON[m - 1]}`; };
const strikeLabel = (s: string) => String(Number(s));                  // SAHI's basket shows "25700", no grouping
const rupees0 = (v: number) => `${v < 0 ? "-" : ""}₹${Math.round(Math.abs(v)).toLocaleString("en-IN")}`;
const two = (v: number) => v.toFixed(2);
/** "Add ₹23,500": the shortfall rounded up to the next ₹500, as SAHI's button does */
const topUp = (short: number) => Math.ceil(short / 500) * 500;
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** The usual name of the strategy ("Long Call", "Short Strangle", "Iron Condor" ...); anything else is a plain "basket". */
export function strategyName(items: BasketItem[]): string {
  const n = items.length;
  if (!n) return "basket";
  const L = items.map((i) => ({ s: i.side, k: i.c.kind, x: Number(i.c.strike), e: i.c.expiry, q: i.lots }));
  const sameExp = L.every((l) => l.e === L[0].e);
  if (n === 1) return `${L[0].s === "BUY" ? "Long" : "Short"} ${L[0].k === "CE" ? "Call" : "Put"}`;
  if (n === 2) {
    const [a, b] = L;
    if (a.k === b.k && a.s !== b.s && a.q === b.q) {
      if (!sameExp && a.x === b.x) return `${a.k === "CE" ? "Call" : "Put"} Calendar`;
      if (sameExp) {
        const lowBuy = (a.x < b.x ? a : b).s === "BUY";
        if (a.k === "CE") return lowBuy ? "Bull Call Spread" : "Bear Call Spread";
        return lowBuy ? "Bear Put Spread" : "Bull Put Spread";
      }
    }
    if (a.k !== b.k && a.s === b.s && a.q === b.q && sameExp) return `${a.s === "BUY" ? "Long" : "Short"} ${a.x === b.x ? "Straddle" : "Strangle"}`;
  }
  if (n === 4 && sameExp && L.every((l) => l.q === L[0].q)) {
    const ce = L.filter((l) => l.k === "CE"), pe = L.filter((l) => l.k === "PE");
    if (ce.length === 2 && pe.length === 2 && ce[0].s !== ce[1].s && pe[0].s !== pe[1].s) {
      const sc = ce.find((l) => l.s === "SELL")!, bc = ce.find((l) => l.s === "BUY")!, sp = pe.find((l) => l.s === "SELL")!, bp = pe.find((l) => l.s === "BUY")!;
      if (bc.x > sc.x && bp.x < sp.x) return sc.x === sp.x ? "Iron Butterfly" : "Iron Condor";
    }
  }
  return "basket";
}

/* ------------------------------------------------------------------ icons (SAHI's two-corner expand / collapse marks) */
const ExpandIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5.6 1.2h5.2v5.2" /><path d="M1.2 5.8V11h5.2" />
  </svg>
);
const CollapseIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M0.8 7.1h4.3v4.3" /><path d="M6.9 0.6v4.3h4.3" />
  </svg>
);
const MinusGlyph = () => <svg width="13" height="13" viewBox="0 0 13 13" aria-hidden="true"><path d="M0.6 6.5h11.8" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" /></svg>;
const PlusGlyph = () => <svg width="13" height="13" viewBox="0 0 13 13" aria-hidden="true"><path d="M0.6 6.5h11.8M6.5 0.6v11.8" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" /></svg>;
/** SAHI's up-down mark after "Buy", "08 Dec", "Call": two flat chevrons */
const UpDown = () => (
  <svg width="10" height="12" viewBox="0 0 10 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
    <path d="M1.5 4.5 5 1.2l3.5 3.3" /><path d="M1.5 7.5 5 10.8l3.5-3.3" />
  </svg>
);

/** Payoff at expiry: profit above zero in green, loss below in red, each filled down to the zero line; scaled to the curve's own range. */
function PayoffChart({ curve, w, h, spot, breakevens, thick = 1.2 }: { curve: [number, number][]; w: number; h: number; spot?: number; breakevens?: number[]; thick?: number }) {
  const id = useMemo(() => `po${Math.random().toString(36).slice(2, 8)}`, []);
  if (curve.length < 2) return null;
  const xs = curve.map((p) => p[0]), ys = curve.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const lo = Math.min(0, ...ys), hi = Math.max(0, ...ys);
  const X = (x: number) => ((x - x0) / (x1 - x0 || 1)) * w;
  const Y = (y: number) => (hi === lo ? h / 2 : ((hi - y) / (hi - lo)) * h);
  const z = Y(0);
  const line = curve.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(2)},${Y(p[1]).toFixed(2)}`).join("");
  const area = `${line}L${w},${z}L0,${z}Z`;
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" className="block overflow-visible">
      <defs>
        <clipPath id={`${id}u`}><rect x="-2" y="-2" width={w + 4} height={z + 2} /></clipPath>
        <clipPath id={`${id}d`}><rect x="-2" y={z} width={w + 4} height={h - z + 2} /></clipPath>
      </defs>
      <path d={area} fill="#1a9a6b" fillOpacity="0.22" clipPath={`url(#${id}u)`} />
      <path d={area} fill="#d33a3a" fillOpacity="0.22" clipPath={`url(#${id}d)`} />
      <path d={line} fill="none" stroke="#1a9a6b" strokeWidth={thick} strokeLinejoin="round" clipPath={`url(#${id}u)`} />
      <path d={line} fill="none" stroke="#d33a3a" strokeWidth={thick} strokeLinejoin="round" clipPath={`url(#${id}d)`} />
      {spot != null && spot >= x0 && spot <= x1 && <line x1={X(spot)} x2={X(spot)} y1="0" y2={h} className="stroke-ink" strokeWidth="1" strokeDasharray="3 3" />}
      {(breakevens ?? []).filter((b) => b >= x0 && b <= x1).map((b) => <circle key={b} cx={X(b)} cy={z} r="3" className="fill-ink" />)}
    </svg>
  );
}

/** SAHI's maroon switch: white knob with a tick on the right when on. */
function MaroonSwitch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
            className={`relative h-[24px] w-[38.5px] shrink-0 rounded-full border-[1.5px] transition-colors ${on ? "bg-[#65043a] border-[#65043a]" : "bg-panel border-ink"}`}>
      <span className={`absolute top-[1.5px] h-[18px] w-[18px] rounded-full grid place-items-center transition-all duration-200 ${on ? "left-[16px] bg-white" : "left-[1.5px] bg-[#333] dark:bg-[#bdbdbd]"}`}>
        {on && <Check size={11} strokeWidth={2.4} color="#65043a" />}
      </span>
    </button>
  );
}

/** Rounded grey stepper of a leg card ("— 25700 +", "— 65 / 1 lot +"); greyed out when Same qty locks it. */
function Pill({ children, onMinus, onPlus, locked, label }: { children: ReactNode; onMinus: () => void; onPlus: () => void; locked?: boolean; label: string }) {
  return (
    <div className={`flex-1 min-w-0 h-[48px] rounded-full flex items-center justify-between px-[5.5px] ${locked ? "bg-[#ececec] dark:bg-[#2a2a2a] text-[#999999] dark:text-[#6a6a6a]" : "bg-[#dddddd] dark:bg-[#3a3a3a] text-ink"}`}>
      <button type="button" aria-label={`Lower ${label}`} disabled={locked} onClick={onMinus} className={`h-full w-6 grid place-items-center ${locked ? "text-[#c2c2c2] dark:text-[#5a5a5a]" : ""}`}><MinusGlyph /></button>
      <div className="min-w-0 text-center">{children}</div>
      <button type="button" aria-label={`Raise ${label}`} disabled={locked} onClick={onPlus} className={`h-full w-6 grid place-items-center ${locked ? "text-[#c2c2c2] dark:text-[#5a5a5a]" : ""}`}><PlusGlyph /></button>
    </div>
  );
}

const Toggle = ({ children, onClick, className = "", label }: { children: ReactNode; onClick: () => void; className?: string; label: string }) => (
  <button type="button" aria-label={label} onClick={onClick} className={`flex items-center gap-[5px] whitespace-nowrap font-medium ${className}`}>
    {children}<UpDown />
  </button>
);

/** A label over a value, as in SAHI's Analyse summary ("You pay (Est.)" / "₹23,338"). */
const Cell = ({ label, value, cls = "" }: { label: string; value: ReactNode; cls?: string }) => (
  <div className="min-w-0">
    <div className="text-[12.25px] leading-[19px] text-[#555555] dark:text-[#a3a3a3] whitespace-nowrap">{label}</div>
    <div className={`text-[13.6px] leading-[20px] font-medium whitespace-nowrap ${cls || "text-ink"}`}>{value}</div>
  </div>
);

export default function BasketPanel({ accountId, title, items, setItems, expiries, rowsFor, ltpOf, product = "NRML" }: {
  accountId: number | null; title: string; items: BasketItem[]; setItems: (f: (b: BasketItem[]) => BasketItem[]) => void;
  expiries: string[]; rowsFor: (expiry: string) => Promise<StrikeRow[]>; ltpOf: (c: BasketContract) => string | null;
  product?: "INTRADAY" | "NRML";
}) {
  const nav = useNavigate();
  const [m, setM] = useState<MarginResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"basket" | "analyse">("basket");
  const [view, setView] = useState<"summary" | "payoff">("summary");
  const [sameQty, setSameQty] = useState(true);
  const [showCharges, setShowCharges] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [placed, setPlaced] = useState<PlaceResult | null>(null);
  const [placeErr, setPlaceErr] = useState("");
  const [expMenu, setExpMenu] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ i: number; x0: number; dx: number } | null>(null);
  const seq = useRef(0);

  // recalculate on every change (add, remove, side, strike, expiry, quantity), and every 15 s while prices move
  const key = JSON.stringify([product, items.map((i) => [i.c.symbol, i.side, i.lots * i.c.lot_size])]);
  useEffect(() => {
    if (!accountId || !items.length) { setM(null); setErr(""); return; }
    let stop = false;
    const run = () => {
      const my = ++seq.current;
      setLoading(true);
      api<MarginResult>(`/api/accounts/${accountId}/basket/margin`, {
        method: "POST", json: { product, legs: items.map((i) => ({ symbol: i.c.symbol, exchange: i.c.exchange, side: i.side, quantity: i.lots * i.c.lot_size })) },
      }).then((r) => { if (!stop && my === seq.current) { setM(r); setErr(""); } })
        .catch((e) => { if (!stop && my === seq.current) setErr((e as Error).message); })
        .finally(() => { if (!stop && my === seq.current) setLoading(false); });
    };
    const t0 = setTimeout(run, 250);
    const t = setInterval(run, 15000);
    return () => { stop = true; clearTimeout(t0); clearInterval(t); };
  }, [accountId, key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (!items.length) setOpen(false); }, [items.length]);
  const sheetOpen = open || !!placed;
  useEffect(() => {
    if (!sheetOpen) return;
    const unlock = lockPageScroll();
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); setPlaced(null); } };
    window.addEventListener("keydown", esc);
    return () => { unlock(); window.removeEventListener("keydown", esc); };
  }, [sheetOpen]);

  const name = `${title} ${strategyName(items)}`;
  const r: MarginResult | null = m && m.status !== "UNAVAILABLE" ? m : null;     // a usable result
  const short = r && r.sufficient === false ? Number(r.shortfall) : 0;
  const pay = r?.payoff ?? null;
  const leg = (i: number) => (r && r.legs.length === items.length ? r.legs[i] : undefined);
  const reqMargin = r && r.funds_needed != null ? Number(r.funds_needed) : null;   // margin to block + charges, as SAHI's "Req margin"
  const allBuy = items.every((i) => i.side === "BUY");
  const ltpNum = (i: number) => Number(leg(i)?.ltp ?? ltpOf(items[i].c) ?? 0);
  // You pay (Est.): premium paid less premium received; Strategy Price: the same per unit of the smallest whole set of lots
  const net = items.reduce((s, it, i) => s + (it.side === "BUY" ? 1 : -1) * ltpNum(i) * it.lots * it.c.lot_size, 0);
  const unit = items.reduce((g, it) => gcd(g, it.lots), 0) || 1;
  const perSet = items.reduce((s, it, i) => s + (it.side === "BUY" ? 1 : -1) * ltpNum(i) * (it.lots / unit), 0);

  const update = (i: number, f: (x: BasketItem) => BasketItem) => setItems((b) => b.map((x, k) => (k === i ? f(x) : x)));
  const setLots = (i: number, lots: number) => setItems((b) => b.map((x, k) => (k === i || (sameQty && i === 0) ? { ...x, lots: Math.max(1, lots) } : x)));
  const remove = (i: number) => setItems((b) => b.filter((_, k) => k !== i));

  /** move a leg to another strike / expiry / CE-PE, keeping side and lots */
  const moveLeg = async (i: number, to: { expiry?: string; kind?: Kind; step?: number }) => {
    const it = items[i];
    const expiry = to.expiry ?? it.c.expiry, kind = to.kind ?? it.c.kind;
    let rows: StrikeRow[];
    try { rows = await rowsFor(expiry); } catch { return; }
    const usable = rows.filter((row) => !!(kind === "CE" ? row.ce : row.pe));
    if (!usable.length) return;
    let at = usable.findIndex((row) => Number(row.strike) === Number(it.c.strike));
    if (at < 0) at = usable.reduce((b, row, k) => (Math.abs(Number(row.strike) - Number(it.c.strike)) < Math.abs(Number(usable[b].strike) - Number(it.c.strike)) ? k : b), 0);
    at = Math.min(usable.length - 1, Math.max(0, at + (to.step ?? 0)));
    const row = usable[at];
    const c = (kind === "CE" ? row.ce : row.pe)!;
    const next: BasketContract = { ...c, strike: row.strike, kind, expiry };
    if (items.some((x, k) => k !== i && x.c.symbol === next.symbol)) return;    // that contract is already a leg
    update(i, (x) => ({ ...x, c: next }));
  };

  const place = async () => {
    if (!accountId || !items.length) return;
    setPlacing(true); setPlaceErr(""); setPlaced(null);
    try {
      const res = await api<PlaceResult>(`/api/accounts/${accountId}/basket/orders`, {
        method: "POST", json: { product, basket_id: uuid().slice(0, 36), legs: items.map((i) => ({ symbol: i.c.symbol, exchange: i.c.exchange, side: i.side, quantity: i.lots * i.c.lot_size })) },
      });
      setPlaced(res);
      if (!res.stopped) setItems(() => []);
    } catch (e) {
      setPlaceErr((e as Error).message);
    } finally {
      setPlacing(false);
    }
  };

  const addFunds = () => nav("/funds");
  const openSheet = () => { setPlaced(null); setPlaceErr(""); setOpen(true); };
  const closeSheet = () => { setOpen(false); setPlaced(null); setExpMenu(null); };

  /* ---------------------------------------------------------------- shared pieces */
  const maxLoss = pay ? (pay.max_loss == null ? "Unlimited" : rupees0(pay.max_loss)) : "—";
  const maxProfit = pay ? (pay.max_profit == null ? "Unlimited" : rupees0(pay.max_profit)) : "—";
  const pop = pay ? `${Math.round(pay.pop)}%` : "—";
  const summaryCard = (
    <div className="h-[48px] rounded-[16px] bg-[#f6f6f6] dark:bg-[#222222] grid grid-cols-3 items-center text-center text-[12.5px] leading-[14.25px]">
      <div><div className="text-[#1a1a1a] dark:text-[#efefef]">Max Loss</div><div className="text-[#a3383e] dark:text-[#e8736b]">{maxLoss}</div></div>
      <div><div className="text-[#1a1a1a] dark:text-[#efefef]">Max Profit</div><div className="text-[#138258] dark:text-[#3fb07e]">{maxProfit}</div></div>
      <div><div className="text-[#1a1a1a] dark:text-[#efefef]">POP</div><div className="text-ink">{pop}</div></div>
    </div>
  );
  const banner = short > 0 && (
    <button type="button" onClick={addFunds} className="w-full h-[40px] px-4 flex items-center gap-2 bg-[#fde5e5] dark:bg-[#3a1f1f] text-left">
      <CircleAlert size={16} strokeWidth={2} className="text-[#a3383e] dark:text-[#e8736b] shrink-0" />
      <span className="flex-1 min-w-0 truncate text-[12.4px] font-medium text-[#a3383e] dark:text-[#e8736b]">{allBuy ? "Insufficient cash balance" : "Insufficient funds"}</span>
      <span className="text-[11.75px] font-medium text-ink">{rupees0(short)}</span>
      <ChevronRight size={18} strokeWidth={2} className="shrink-0 -mr-[1px] text-ink" />
    </button>
  );
  const note = (m && m.status !== "OK") || err || placeErr ? (
    <div className={`px-4 py-[6px] text-[11px] leading-[15px] bg-[#fff7e8] dark:bg-[#3a2e1a] ${m?.status === "UNAVAILABLE" || err || placeErr ? "text-[#a3383e] dark:text-[#e8736b]" : "text-[#8a5a00] dark:text-[#e0a24a]"}`}>
      {placeErr || err || (m?.status === "UNAVAILABLE" ? (m.error ?? "Margin unavailable right now") : m?.notes.join(" · "))}
    </div>
  ) : null;
  const footer = (inSheet: boolean) => (
    <div className="relative px-4 pt-2 pb-[calc(12px+env(safe-area-inset-bottom))] lg:pb-3 flex items-center justify-between gap-3 bg-panel">
      <div className="min-w-0 text-[12.15px] leading-[16px] font-medium whitespace-nowrap -translate-y-[1px]">
        <div className="text-[#353535] dark:text-[#d4d4d4]">Est. balance: {m ? rupees0(Number(m.available_balance)) : "—"}</div>
        <div className={short > 0 ? "text-[#a3383e] dark:text-[#e8736b]" : "text-[#353535] dark:text-[#d4d4d4]"}>Req margin{m?.status === "ESTIMATE" ? "*" : ""}: {reqMargin != null ? rupees0(reqMargin) : loading ? "…" : "—"}</div>
        <div className="text-[#222222] dark:text-[#efefef]">
          <button type="button" onClick={() => setShowCharges(!showCharges)} className="underline underline-offset-[2px] decoration-[1px]">Charges:</button>{" "}
          {r && r.charges != null ? inr(r.charges) : "—"}
        </div>
      </div>
      {inSheet && short > 0
        ? <button type="button" onClick={addFunds} className="shrink-0 h-[48px] px-6 rounded-full bg-[#101010] dark:bg-[#efefef] text-onink text-[14px] font-medium whitespace-nowrap pb-[3px]">Add {rupees0(topUp(short))}</button>
        : inSheet
          ? <button type="button" disabled={placing || !r} onClick={place} className="shrink-0 h-[48px] px-6 rounded-full bg-[#101010] dark:bg-[#efefef] text-onink text-[14px] font-medium whitespace-nowrap pb-[3px] disabled:opacity-50">
              {placing ? "Placing…" : "Place order"}</button>
          : <button type="button" onClick={openSheet} className="shrink-0 h-[48px] px-6 rounded-full bg-[#101010] dark:bg-[#efefef] text-onink text-[16.5px] font-medium whitespace-nowrap">Review basket ({items.length})</button>}
      {showCharges && r && (
        <>
          <div className="fixed inset-0 z-[1]" onClick={() => setShowCharges(false)} />
          <div className="absolute z-[2] left-4 bottom-full mb-2 w-[260px] rounded-[14px] bg-pop shadow-float px-3 py-2.5 space-y-1 text-[12px]">
            {items.map((it, i) => (
              <div key={it.c.symbol} className="flex justify-between gap-3">
                <span className="truncate">{it.side === "BUY" ? "Buy" : "Sell"} {strikeLabel(it.c.strike)} {it.c.kind === "CE" ? "Call" : "Put"} · {expiryLabel(it.c.expiry)}</span>
                <span>{leg(i) ? inr(leg(i)!.charges) : "—"}</span>
              </div>
            ))}
            <div className="text-[11px] text-muted pt-0.5">Brokerage, STT, exchange, SEBI, stamp duty and GST on placing these orders.</div>
          </div>
        </>
      )}
    </div>
  );

  /* ---------------------------------------------------------------- leg card */
  const card = (it: BasketItem, i: number) => {
    const locked = sameQty && i > 0;
    const buy = it.side === "BUY";
    const dx = drag?.i === i ? Math.min(0, drag.dx) : 0;
    return (
      <div key={it.c.symbol} className="relative rounded-[16px] bg-[#fde5e5] dark:bg-[#3a1f1f] overflow-hidden">
        {dx < 0 && <div className="absolute inset-y-0 right-4 flex items-center text-[13px] text-[#a3383e] dark:text-[#e8736b]">Remove</div>}
        <div className="relative rounded-[16px] bg-[#f6f6f6] dark:bg-[#222222] px-4 touch-pan-y"
             style={{ transform: dx ? `translateX(${dx}px)` : undefined, transition: drag?.i === i ? "none" : "transform .2s" }}
             onPointerDown={(e) => { if (e.pointerType !== "mouse") setDrag({ i, x0: e.clientX, dx: 0 }); }}
             onPointerMove={(e) => { if (drag?.i === i) setDrag({ ...drag, dx: e.clientX - drag.x0 }); }}
             onPointerUp={() => { if (drag?.i === i && drag.dx < -90) remove(i); setDrag(null); }}
             onPointerCancel={() => setDrag(null)}>
          <div className="h-[41px] pt-[6px] flex items-center border-b border-[#dedede] dark:border-[#2e2e2e] text-[14.1px]">
            <Toggle label={`${buy ? "Buy" : "Sell"}: switch side`} onClick={() => update(i, (x) => ({ ...x, side: x.side === "BUY" ? "SELL" : "BUY" }))}
                    className={`w-[62px] ${buy ? "text-[#138258] dark:text-[#3fb07e]" : "text-[#a3383e] dark:text-[#e8736b]"}`}>{buy ? "Buy" : "Sell"}</Toggle>
            <div className="relative">
              <Toggle label="Change expiry" onClick={() => setExpMenu(expMenu === i ? null : i)} className="text-ink">{expiryLabel(it.c.expiry)}</Toggle>
              {expMenu === i && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setExpMenu(null)} />
                  <div className="absolute z-50 top-[26px] -left-2 w-[140px] max-h-[230px] overflow-y-auto rounded-[16px] bg-pop shadow-float p-1.5">
                    {expiries.map((e) => (
                      <button key={e} type="button" onClick={() => { setExpMenu(null); void moveLeg(i, { expiry: e }); }}
                              className={`w-full h-[36px] px-3 rounded-[12px] flex items-center justify-between text-[14px] ${e === it.c.expiry ? "bg-[#ececec] dark:bg-[#2a2a2a]" : "hover:bg-soft"}`}>
                        {expiryLabel(e)}{e === it.c.expiry && <Check size={16} strokeWidth={1.8} />}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            <span className="ml-auto whitespace-nowrap text-ink font-medium">LTP :&nbsp; {leg(i)?.ltp ?? ltpOf(it.c) ?? "—"}</span>
          </div>
          <div className="py-2 flex items-center">
            <Toggle label={`${it.c.kind === "CE" ? "Call" : "Put"}: switch to ${it.c.kind === "CE" ? "Put" : "Call"}`} onClick={() => void moveLeg(i, { kind: it.c.kind === "CE" ? "PE" : "CE" })}
                    className="w-[54px] shrink-0 text-[14.1px] text-ink -translate-y-[1px]">{it.c.kind === "CE" ? "Call" : "Put"}</Toggle>
            <div className="flex-1 min-w-0 flex gap-2">
              <Pill label="strike" onMinus={() => void moveLeg(i, { step: -1 })} onPlus={() => void moveLeg(i, { step: 1 })}>
                <span className="block text-[14.6px] leading-[20px] font-medium -translate-y-[1px]">{strikeLabel(it.c.strike)}</span>
              </Pill>
              <Pill label="quantity" locked={locked} onMinus={() => setLots(i, it.lots - 1)} onPlus={() => setLots(i, it.lots + 1)}>
                <span className="block text-[15.4px] leading-[17px] font-medium -translate-y-[1px]">{it.lots * it.c.lot_size}</span>
                <span className={`block text-[9.75px] leading-[11px] ${locked ? "text-[#b5b5b5] dark:text-[#5a5a5a]" : "text-[#6e6e6e] dark:text-[#8a8a8a]"}`}>{it.lots} lot{it.lots > 1 ? "s" : ""}</span>
              </Pill>
            </div>
          </div>
        </div>
      </div>
    );
  };

  /* ---------------------------------------------------------------- Analyse tab */
  const spotNow = pay?.spot ?? null;
  const breakevenText = pay && pay.breakevens.length
    ? pay.breakevens.map((b) => `${two(b)}${spotNow ? ` (${two(((b - spotNow) / spotNow) * 100)}%)` : ""}`).join(", ")
    : "—";
  const g = r?.greeks ?? null;
  const analyse = (
    <div className="pb-6">
      <button type="button" onClick={() => setTab("basket")} className="mx-4 w-[calc(100%-32px)] h-[60px] pt-[10px] flex items-center justify-between border-b border-[#e8e8e8] dark:border-[#2e2e2e]">
        <span className="text-[14.5px] font-medium">View basket ({items.length})</span>
        <ChevronRight size={26} strokeWidth={1.8} className="-mr-[2px]" />
      </button>
      <div className="pl-5 pr-4 mt-[12px] flex gap-2">
        {(["summary", "payoff"] as const).map((v) => (
          <button key={v} type="button" onClick={() => setView(v)}
                  className={`h-[31.5px] rounded-full flex items-center gap-[8px] text-[14.5px] whitespace-nowrap ${view === v ? "border-[1.5px] border-[#131313] dark:border-[#efefef] text-ink font-medium text-[14.1px] pl-[16.5px] pr-[12px]" : "border border-[#e1e1e1] dark:border-[#2e2e2e] text-[#555555] dark:text-[#a3a3a3] px-[17px]"}`}>
            {v === "summary" ? "Summary" : "Payoff graph"}{view === v && <Check size={16} strokeWidth={1.8} />}
          </button>
        ))}
      </div>
      {view === "summary" ? (
        <div className="px-4">
          <div className="mt-[12.5px]">{summaryCard}</div>
          <div className="mt-[12px] flex justify-between gap-2">
            <Cell label={net < 0 ? "You get (Est.)" : "You pay (Est.)"} value={r ? rupees0(Math.abs(net)) : "—"} />
            <Cell label="Margin reqd." value={reqMargin != null ? rupees0(reqMargin) : "—"} />
            <Cell label="Strategy Price" value={r ? `${perSet < 0 ? "Get" : "Pay"} ₹${two(Math.abs(perSet))}` : "—"} />
          </div>
          <div className="mt-[28px] flex justify-between gap-2">
            <Cell label="Delta" value={g ? two(g.delta) : "—"} />
            <Cell label="Theta" value={g ? two(g.theta) : "—"} />
            <Cell label="Gamma" value={g ? g.gamma.toFixed(4) : "—"} />
            <Cell label="Vega" value={g ? two(g.vega) : "—"} />
          </div>
          <div className="mt-[18.5px]"><Cell label="Breakeven" value={<span className="whitespace-normal">{breakevenText}</span>} /></div>
          {r && r.required_margin != null && (
            <>
              <div className="mt-[20px] flex justify-between gap-2">
                <Cell label="Hedge benefit" value={rupees0(Number(r.hedge_benefit ?? 0))} cls={Number(r.hedge_benefit ?? 0) > 0 ? "text-[#138258] dark:text-[#3fb07e]" : ""} />
                <Cell label="Without hedge" value={rupees0(Number(r.margin_without_hedge ?? 0))} />
                <Cell label="Margin data" value={r.source === "NSE_SPAN" ? "NSE SPAN" : "Estimate"} />
              </div>
              <div className="mt-[20px] text-[12px] leading-[19px] text-[#555555] dark:text-[#a3a3a3]">Margin by leg</div>
              {items.map((it, i) => {
                const ml = leg(i);
                return (
                  <div key={it.c.symbol} className="flex items-center justify-between gap-3 text-[13px] leading-[22px]">
                    <span className="truncate"><span className={it.side === "BUY" ? "text-[#138258] dark:text-[#3fb07e]" : "text-[#a3383e] dark:text-[#e8736b]"}>{it.side === "BUY" ? "Buy" : "Sell"}</span> {strikeLabel(it.c.strike)} {it.c.kind === "CE" ? "Call" : "Put"} · {expiryLabel(it.c.expiry)}</span>
                    <span className="whitespace-nowrap text-[#555555] dark:text-[#a3a3a3]">{ml ? `${ml.hedge_label}${ml.hedge === "PARTIAL" ? ` ${ml.covered_qty}/${ml.quantity}` : ""} · ` : ""}<span className="text-ink">{ml ? rupees0(Number(ml.individual_margin)) : "—"}</span></span>
                  </div>
                );
              })}
            </>
          )}
        </div>
      ) : (
        <div className="px-4 mt-[12.5px]">
          {pay ? (
            <div className="rounded-[16px] bg-[#f6f6f6] dark:bg-[#222222] px-3 pt-4 pb-3">
              <PayoffChart curve={pay.curve} w={300} h={180} spot={pay.spot} breakevens={pay.breakevens} thick={1.6} />
              <div className="mt-2 flex justify-between text-[11px] text-[#555555] dark:text-[#a3a3a3]">
                <span>{Math.round(pay.curve[0][0])}</span><span>P&amp;L on expiry {expiryLabel(pay.expiry)}</span><span>{Math.round(pay.curve[pay.curve.length - 1][0])}</span>
              </div>
            </div>
          ) : <div className="py-10 text-center text-[13px] text-[#555555] dark:text-[#a3a3a3]">{loading ? "Calculating…" : "Payoff unavailable"}</div>}
          {pay?.mixed_expiry && <div className="mt-2 text-[11px] text-[#555555] dark:text-[#a3a3a3]">Legs expiring later are valued at their intrinsic value on {expiryLabel(pay.expiry)}.</div>}
          <div className="mt-[13.5px] flex justify-between gap-2">
            <Cell label="Max Loss" value={maxLoss} cls="text-[#a3383e] dark:text-[#e8736b]" />
            <Cell label="Max Profit" value={maxProfit} cls="text-[#138258] dark:text-[#3fb07e]" />
            <Cell label="POP" value={pop} />
          </div>
        </div>
      )}
    </div>
  );

  if (!items.length && !placed) return null;
  return (
    <>
      {/* collapsed panel over the chain */}
      {items.length > 0 && !sheetOpen && (
        <div className="fixed inset-x-0 bottom-0 z-30 bg-panel rounded-t-[20px] shadow-[0_-4px_18px_rgba(0,0,0,0.07)] lg:static lg:mt-3 lg:rounded-[20px] lg:border lg:border-line lg:shadow-none overflow-visible">
          <div className="px-4 h-[66px] flex items-center justify-between gap-3">
            <div className="min-w-0 truncate text-[16.5px] font-medium text-ink">{name}</div>
            <button type="button" aria-label="Open basket" onClick={openSheet} className="h-8 w-8 shrink-0 grid place-items-center translate-y-[6px] text-ink"><ExpandIcon /></button>
          </div>
          <div className="px-4 h-[59px] flex items-center justify-between">
            <div className="flex text-[12.5px] leading-[14.5px]">
              <div className="w-[84px]"><div className="text-[#1a1a1a] dark:text-[#efefef]">Max Loss</div><div className="text-[#a3383e] dark:text-[#e8736b]">{maxLoss}</div></div>
              <div className="w-[84px]"><div className="text-[#1a1a1a] dark:text-[#efefef]">Max Profit</div><div className="text-[#138258] dark:text-[#3fb07e]">{maxProfit}</div></div>
              <div className="w-[84px]"><div className="text-[#1a1a1a] dark:text-[#efefef]">POP</div><div className="text-ink">{pop}</div></div>
            </div>
            <button type="button" aria-label="Payoff" onClick={() => { openSheet(); setTab("analyse"); setView("payoff"); }}
                    className="w-[75px] h-[48px] shrink-0 rounded-[12px] bg-[#eeeeee] dark:bg-[#2a2a2a] pt-[5px] pl-[18.5px]">
              {pay && <PayoffChart curve={pay.curve} w={38} h={36.5} />}
            </button>
          </div>
          <div className="h-[11px] border-b border-[#e3e3e3] dark:border-[#2e2e2e]" />
          <div className="h-[17px]" />
          {note}
          {banner}
          {footer(false)}
        </div>
      )}

      {/* the basket sheet */}
      {sheetOpen && createPortal(
        <div className="fixed inset-0 z-[70]" role="dialog" aria-modal="true" aria-label={name}>
          <div className="absolute inset-0 bg-black/50 animate-backdrop" onClick={closeSheet} />
          <div className="absolute inset-x-0 top-[64px] bottom-0 lg:inset-auto lg:left-1/2 lg:top-1/2 lg:-translate-x-1/2 lg:-translate-y-1/2 lg:w-[440px] lg:h-[86vh]
                          bg-panel rounded-t-[20px] lg:rounded-[20px] shadow-sheet animate-sheet lg:animate-fade flex flex-col overflow-hidden">
            <div className="shrink-0 h-[65px] px-4 flex items-center justify-between gap-3">
              <h2 className="min-w-0 truncate text-[16.5px] font-medium text-ink">{placed ? `${title} basket` : name}</h2>
              <button type="button" aria-label="Collapse basket" onClick={closeSheet} className="h-8 w-8 shrink-0 grid place-items-center translate-y-[6px] text-ink"><CollapseIcon /></button>
            </div>

            {placed ? (
              <div className="flex-1 overflow-y-auto px-4 py-4 space-y-2">
                {placed.orders.map((o) => (
                  <div key={o.index} className="flex justify-between gap-3 text-[14px]">
                    <span><span className={o.side === "BUY" ? "text-[#138258] dark:text-[#3fb07e]" : "text-[#a3383e] dark:text-[#e8736b]"}>{o.side === "BUY" ? "Buy" : "Sell"}</span> {o.symbol}</span>
                    <span className={o.status === "REJECTED" ? "text-[#a3383e] dark:text-[#e8736b]" : "text-[#138258] dark:text-[#3fb07e]"}>{o.status === "REJECTED" ? (o.reject_reason ?? "Rejected") : o.status.replace("_", " ").toLowerCase()}</span>
                  </div>
                ))}
                {placed.stopped && <div className="text-[13px] text-[#a3383e] dark:text-[#e8736b]">Stopped at {placed.stopped.symbol}: {placed.stopped.error}{placed.not_sent.length ? ` · not sent: ${placed.not_sent.join(", ")}` : ""}</div>}
                {!placed.stopped && <div className="text-[13px] text-[#555555] dark:text-[#a3a3a3] pt-1">All legs sent. Track them in Orders and Positions.</div>}
                <button type="button" onClick={() => { closeSheet(); nav("/positions"); }} className="w-full h-[48px] mt-3 rounded-full bg-[#101010] dark:bg-[#efefef] text-onink text-[16px] font-medium">View positions</button>
              </div>
            ) : (
              <>
                <div className="shrink-0 border-b border-[#e1e1e1] dark:border-[#2e2e2e]">
                  <div className="mx-4 grid grid-cols-2 h-[44px]">
                    {([["basket", "Basket"], ["analyse", "Analyse"]] as const).map(([v, label]) => (
                      <button key={v} type="button" onClick={() => setTab(v)} className={`relative ${tab === v ? "pb-[7px] text-[16.5px] text-ink font-medium" : "pb-[4px] text-[16px] text-[#4a4a4a] dark:text-[#bdbdbd]"}`}>
                        {label}{tab === v && <span className="absolute inset-x-0 -bottom-px h-[2px] bg-[#131313] dark:bg-[#efefef]" />}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
                  {tab === "basket" ? (
                    <>
                      <div className="h-[64px] pt-[4px] px-6 flex items-center justify-between">
                        <button type="button" onClick={() => setItems(() => [])} className="text-[13px] text-ink underline underline-offset-[3px] decoration-[1px]">Clear all</button>
                        <div className="flex items-center gap-2 text-[12px] text-ink">Same qty
                          <MaroonSwitch on={sameQty} label="Same quantity for every leg" onChange={(v) => { setSameQty(v); if (v && items.length) setItems((b) => b.map((x) => ({ ...x, lots: b[0].lots }))); }} />
                        </div>
                      </div>
                      <div className="px-4 pb-4 space-y-[10px]">{items.map(card)}</div>
                    </>
                  ) : analyse}
                </div>

                <div className="shrink-0">
                  {tab === "basket" && <div className="px-4 pt-4 pb-4">{summaryCard}</div>}
                  {note}
                  {banner}
                  {footer(true)}
                </div>
              </>
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
