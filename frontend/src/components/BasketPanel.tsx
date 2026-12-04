/** Option-chain basket, laid out like the SAHI app: a collapsed panel over the chain (strategy name, max loss / profit, POP, payoff,
 *  balance / required margin / charges) and the full "basket" sheet (legs you can flip, re-strike, re-expire and size; Analyse tab).
 *  Every number about margin comes from the backend (/basket/margin: NSE SPAN hedged margin), recalculated on every change. */
import { ChevronDown, ChevronRight, CircleAlert, Maximize, Minus, Plus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../services/api";
import { inr } from "../utils/format";
import { uuid } from "../utils/uuid";
import { Segmented, Sheet, Switch } from "./ui";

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
export interface MarginResult {
  status: "OK" | "STALE" | "ESTIMATE" | "UNAVAILABLE"; source: string | null; error?: string; notes: string[]; computed_at: string;
  span_file: { available: boolean; date?: string; file?: string | null; stale?: boolean };
  legs: MarginLeg[]; available_balance: string;
  required_margin?: string; margin_without_hedge?: string; hedge_benefit?: string; span?: string; exposure?: string; premium?: string;
  charges?: string; margin_to_block?: string; funds_needed?: string; shortfall?: string; sufficient?: boolean; payoff?: Payoff | null;
}
interface PlaceResult { orders: { index: number; status: string; reject_reason: string | null; side: string; symbol: string }[];
  stopped: { index: number; symbol: string; error: string } | null; not_sent: string[] }

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const expiryLabel = (iso: string) => { const [, m, d] = iso.split("-").map(Number); return `${String(d).padStart(2, "0")} ${MON[m - 1]}`; };
const strikeLabel = (s: string) => Number(s).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const rupees0 = (v: number) => `₹${Math.round(v).toLocaleString("en-IN")}`;
const money = (v: string | number | null | undefined) => (v == null ? "—" : inr(v));

/** The usual name of the strategy the legs make ("Long Call", "Bull Put Spread", "Iron Condor" ...). */
export function strategyName(items: BasketItem[]): string {
  const n = items.length;
  if (!n) return "Basket";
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
    if (a.k !== b.k && a.s === b.s && sameExp) return `${a.s === "BUY" ? "Long" : "Short"} ${a.x === b.x ? "Straddle" : "Strangle"}`;
  }
  if (n === 4 && sameExp) {
    const ce = L.filter((l) => l.k === "CE"), pe = L.filter((l) => l.k === "PE");
    if (ce.length === 2 && pe.length === 2 && ce[0].s !== ce[1].s && pe[0].s !== pe[1].s) {
      const sc = ce.find((l) => l.s === "SELL")!, bc = ce.find((l) => l.s === "BUY")!, sp = pe.find((l) => l.s === "SELL")!, bp = pe.find((l) => l.s === "BUY")!;
      if (bc.x > sc.x && bp.x < sp.x) return sc.x === sp.x ? "Iron Butterfly" : "Iron Condor";
    }
  }
  return "Custom Strategy";
}

/** Small payoff curve: profit above the zero line in green, loss below in red. */
function PayoffChart({ curve, w, h, spot, breakevens }: { curve: [number, number][]; w: number; h: number; spot?: number; breakevens?: number[] }) {
  const clip = useMemo(() => `pc${Math.random().toString(36).slice(2, 8)}`, []);
  if (curve.length < 2) return null;
  const xs = curve.map((p) => p[0]), ys = curve.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const m = Math.max(1, ...ys.map(Math.abs));
  const X = (x: number) => ((x - x0) / (x1 - x0 || 1)) * w;
  const Y = (y: number) => h / 2 - (y / m) * (h / 2 - 2);
  const line = curve.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join("");
  const area = `${line}L${w},${h / 2}L0,${h / 2}Z`;
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" className="block">
      <defs>
        <clipPath id={`${clip}u`}><rect x="0" y="0" width={w} height={h / 2} /></clipPath>
        <clipPath id={`${clip}d`}><rect x="0" y={h / 2} width={w} height={h / 2} /></clipPath>
      </defs>
      <path d={area} fill="#1a9a6b" fillOpacity="0.16" clipPath={`url(#${clip}u)`} />
      <path d={area} fill="#d33a3a" fillOpacity="0.14" clipPath={`url(#${clip}d)`} />
      <line x1="0" x2={w} y1={h / 2} y2={h / 2} stroke="#bdbdbd" strokeWidth="1" strokeDasharray="3 3" />
      <path d={line} fill="none" stroke="#1a9a6b" strokeWidth="1.6" clipPath={`url(#${clip}u)`} />
      <path d={line} fill="none" stroke="#d33a3a" strokeWidth="1.6" clipPath={`url(#${clip}d)`} />
      {spot != null && spot >= x0 && spot <= x1 && <line x1={X(spot)} x2={X(spot)} y1="0" y2={h} stroke="#111" strokeWidth="1" />}
      {(breakevens ?? []).filter((b) => b >= x0 && b <= x1).map((b) => <circle key={b} cx={X(b)} cy={h / 2} r="2.6" fill="#111" />)}
    </svg>
  );
}

function Stepper({ value, onMinus, onPlus, disabled, label, sub }: { value: string; onMinus: () => void; onPlus: () => void; disabled?: boolean; label: string; sub?: string }) {
  return (
    <div className={`flex items-center h-[36px] rounded-full border border-line ${disabled ? "opacity-45" : ""}`}>
      <button type="button" aria-label={`Lower ${label}`} disabled={disabled} onClick={onMinus} className="h-full w-8 grid place-items-center"><Minus size={15} /></button>
      <span className="min-w-[64px] text-center leading-tight">
        <span className="block text-[14px]">{value}</span>
        {sub && <span className="block text-[10.5px] text-muted">{sub}</span>}
      </span>
      <button type="button" aria-label={`Raise ${label}`} disabled={disabled} onClick={onPlus} className="h-full w-8 grid place-items-center"><Plus size={15} /></button>
    </div>
  );
}

const HEDGE_CLS: Record<MarginLeg["hedge"], string> = {
  HEDGED: "bg-buybg text-buy", PARTIAL: "bg-[#fff1d6] text-[#8a5a00]", UNHEDGED: "bg-sellbg text-sell", HEDGE: "bg-[#e8eefc] text-[#2b4fa8]", BUY: "bg-soft text-muted",
};

export default function BasketPanel({ accountId, title, items, setItems, expiries, rowsFor, ltpOf, product, setProduct }: {
  accountId: number | null; title: string; items: BasketItem[]; setItems: (f: (b: BasketItem[]) => BasketItem[]) => void;
  expiries: string[]; rowsFor: (expiry: string) => Promise<StrikeRow[]>; ltpOf: (c: BasketContract) => string | null;
  product: "INTRADAY" | "NRML"; setProduct: (p: "INTRADAY" | "NRML") => void;
}) {
  const nav = useNavigate();
  const [m, setM] = useState<MarginResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"basket" | "analyse">("basket");
  const [sameQty, setSameQty] = useState(false);
  const [showCharges, setShowCharges] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [placed, setPlaced] = useState<PlaceResult | null>(null);
  const [placeErr, setPlaceErr] = useState("");
  const [expMenu, setExpMenu] = useState<number | null>(null);
  const seq = useRef(0);

  // recalculate on every change (add, remove, side, strike, expiry, quantity, product), and every 15 s while prices move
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

  const name = `${title} ${strategyName(items)}`;
  const r: MarginResult | null = m && m.status !== "UNAVAILABLE" ? m : null;     // a usable result
  const short = r && r.sufficient === false ? Number(r.shortfall) : 0;
  const pay = r?.payoff ?? null;
  const leg = (i: number) => (r && r.legs.length === items.length ? r.legs[i] : undefined);

  const update = (i: number, f: (x: BasketItem) => BasketItem) => setItems((b) => b.map((x, k) => (k === i ? f(x) : x)));
  const setLots = (i: number, lots: number) => setItems((b) => b.map((x, k) => (k === i || (sameQty && i === 0) ? { ...x, lots: Math.max(1, lots) } : x)));

  /** move a leg to another strike / expiry / CE-PE, keeping side and lots */
  const moveLeg = async (i: number, to: { expiry?: string; kind?: Kind; step?: number }) => {
    const it = items[i];
    const expiry = to.expiry ?? it.c.expiry, kind = to.kind ?? it.c.kind;
    let rows: StrikeRow[];
    try { rows = await rowsFor(expiry); } catch { return; }
    const has = (r: StrikeRow) => !!(kind === "CE" ? r.ce : r.pe);
    const usable = rows.filter(has);
    if (!usable.length) return;
    let at = usable.findIndex((r) => Number(r.strike) === Number(it.c.strike));
    if (at < 0) at = usable.reduce((b, r, k) => (Math.abs(Number(r.strike) - Number(it.c.strike)) < Math.abs(Number(usable[b].strike) - Number(it.c.strike)) ? k : b), 0);
    at = Math.min(usable.length - 1, Math.max(0, at + (to.step ?? 0)));
    const r = usable[at];
    const c = (kind === "CE" ? r.ce : r.pe)!;
    const next: BasketContract = { ...c, strike: r.strike, kind, expiry };
    if (items.some((x, k) => k !== i && x.c.symbol === next.symbol)) return;    // that contract is already a leg
    update(i, (x) => ({ ...x, c: next }));
  };

  const place = async () => {
    if (!accountId || !items.length) return;
    setPlacing(true); setPlaceErr(""); setPlaced(null);
    try {
      const r = await api<PlaceResult>(`/api/accounts/${accountId}/basket/orders`, {
        method: "POST", json: { product, basket_id: uuid().slice(0, 36), legs: items.map((i) => ({ symbol: i.c.symbol, exchange: i.c.exchange, side: i.side, quantity: i.lots * i.c.lot_size })) },
      });
      setPlaced(r);
      if (!r.stopped) setItems(() => []);
    } catch (e) {
      setPlaceErr((e as Error).message);
    } finally {
      setPlacing(false);
    }
  };

  const addFunds = () => nav("/funds");
  const shortBanner = short > 0 && (
    <button type="button" onClick={addFunds} className="w-full flex items-center gap-2.5 px-4 py-2.5 bg-sellbg text-left">
      <CircleAlert size={18} className="text-sell shrink-0" />
      <span className="flex-1 text-[13px] leading-snug">Insufficient funds. Add <b className="font-semibold">{rupees0(Math.ceil(short))}</b> to place this basket</span>
      <ChevronRight size={18} className="shrink-0" />
    </button>
  );
  const statusNote = m && m.status !== "OK" && (
    <div className={`px-4 py-2 text-[12px] leading-snug ${m.status === "UNAVAILABLE" ? "text-sell" : "text-[#8a5a00]"} bg-[#fffaf0]`}>
      {m.status === "UNAVAILABLE" ? (m.error ?? "Margin unavailable right now") : m.notes.join(" · ")}
    </div>
  );
  const footer = (inSheet: boolean) => (
    <div className="px-4 pt-3 pb-[calc(12px+env(safe-area-inset-bottom))] lg:pb-3">
      <div className="grid grid-cols-3 gap-2 text-[11.5px] text-muted">
        <div>Est. balance<div className="mt-0.5 text-[14px] text-ink">{m ? rupees0(Number(m.available_balance)) : "—"}</div></div>
        <div>Req margin{m?.status === "ESTIMATE" && <span title="Estimate"> *</span>}
          <div className={`mt-0.5 text-[14px] ${short > 0 ? "text-sell" : "text-ink"}`}>{r && r.required_margin != null ? rupees0(Number(r.required_margin)) : loading ? "…" : "—"}</div>
        </div>
        <div className="text-right">
          <button type="button" onClick={() => setShowCharges(!showCharges)} className="underline underline-offset-2 decoration-dotted">Charges</button>
          <div className="mt-0.5 text-[14px] text-ink">{r && r.charges != null ? inr(r.charges) : "—"}</div>
        </div>
      </div>
      {showCharges && r && (
        <div className="mt-2 rounded-xl bg-soft px-3 py-2 space-y-1 text-[12px]">
          {items.map((it, i) => (
            <div key={it.c.symbol} className="flex justify-between gap-3"><span className="truncate">{it.side === "BUY" ? "Buy" : "Sell"} {strikeLabel(it.c.strike)} {it.c.kind} · {expiryLabel(it.c.expiry)}</span><span>{money(leg(i)?.charges)}</span></div>
          ))}
          <div className="text-[11px] text-muted pt-0.5">Brokerage, STT, exchange, SEBI, stamp duty and GST, entry leg only.</div>
        </div>
      )}
      {short > 0
        ? <button type="button" onClick={addFunds} className="btn w-full h-12 mt-3 text-[16px] text-white bg-ink">Add {rupees0(Math.ceil(short))}</button>
        : inSheet
          ? <button type="button" disabled={placing || !r} onClick={place} className="btn w-full h-12 mt-3 text-[16px] text-white bg-ink disabled:opacity-50">
              {placing ? "Placing…" : `Place ${items.length} order${items.length > 1 ? "s" : ""}`}</button>
          : <button type="button" onClick={() => { setPlaced(null); setPlaceErr(""); setOpen(true); }} className="btn w-full h-12 mt-3 text-[16px] text-white bg-ink">Review basket ({items.length})</button>}
    </div>
  );
  const stats = (
    <div className="grid grid-cols-3 gap-2 text-[11.5px] text-muted">
      <div>Max loss<div className="mt-0.5 text-[14px] text-sell">{pay ? (pay.max_loss == null ? "Unlimited" : rupees0(pay.max_loss)) : "—"}</div></div>
      <div>Max profit<div className="mt-0.5 text-[14px] text-up">{pay ? (pay.max_profit == null ? "Unlimited" : rupees0(pay.max_profit)) : "—"}</div></div>
      <div>POP<div className="mt-0.5 text-[14px] text-ink">{pay ? `${Math.round(pay.pop)}%` : "—"}</div></div>
    </div>
  );

  if (!items.length && !placed) return null;
  return (
    <>
      {/* collapsed panel */}
      {items.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 bg-white rounded-t-[20px] shadow-[0_-6px_24px_rgba(0,0,0,.10)] lg:static lg:mt-3 lg:rounded-[20px] lg:border lg:border-line lg:shadow-none overflow-hidden">
          <div className="px-4 pt-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="text-[16px] font-medium truncate">{name}</div>
              <button type="button" aria-label="Open basket" onClick={() => { setPlaced(null); setPlaceErr(""); setOpen(true); }} className="h-8 w-8 -mr-1 grid place-items-center rounded-full hover:bg-soft"><Maximize size={17} /></button>
            </div>
            <div className="mt-2 flex items-center gap-3 pb-3">
              <div className="flex-1">{stats}</div>
              {pay && <PayoffChart curve={pay.curve} w={76} h={38} />}
            </div>
          </div>
          {shortBanner}
          {statusNote}
          {err && <div className="px-4 py-2 text-[12px] text-sell bg-[#fffaf0]">{err}</div>}
          <div className="border-t border-line">{footer(false)}</div>
        </div>
      )}

      {/* the full basket */}
      <Sheet open={open || !!placed} onClose={() => { setOpen(false); setPlaced(null); }} label={`${title} basket`}>
        <div className="flex flex-col">
          <div className="px-5 pt-2 flex items-center justify-between">
            <h2 className="text-[19px] font-medium">{title} basket</h2>
            <button type="button" aria-label="Close" onClick={() => { setOpen(false); setPlaced(null); }} className="h-9 w-9 -mr-2 grid place-items-center rounded-full hover:bg-soft"><X size={20} /></button>
          </div>

          {placed ? (
            <div className="px-5 py-4 space-y-2">
              {placed.orders.map((o) => (
                <div key={o.index} className="flex justify-between gap-3 text-[14px]">
                  <span>{o.side === "BUY" ? "Buy" : "Sell"} {o.symbol}</span>
                  <span className={o.status === "REJECTED" ? "text-sell" : "text-up"}>{o.status === "REJECTED" ? (o.reject_reason ?? "Rejected") : o.status.replace("_", " ").toLowerCase()}</span>
                </div>
              ))}
              {placed.stopped && <div className="text-[13px] text-sell">Stopped at {placed.stopped.symbol}: {placed.stopped.error}{placed.not_sent.length ? ` · not sent: ${placed.not_sent.join(", ")}` : ""}</div>}
              {!placed.stopped && <div className="text-[13.5px] text-muted pt-1">All legs sent. Track them in Orders and Positions.</div>}
              <button type="button" onClick={() => { setPlaced(null); setOpen(false); nav("/positions"); }} className="btn w-full h-11 mt-3 text-[15px] text-white bg-ink">View positions</button>
            </div>
          ) : (
            <>
              <div className="px-5 pt-3 flex items-center justify-between gap-3">
                <Segmented size="sm" tone="light" items={[["basket", "Basket"], ["analyse", "Analyse"]]} value={tab} onChange={setTab} />
                <Segmented size="sm" tone="light" items={[["INTRADAY", "Intraday"], ["NRML", "Overnight"]]} value={product} onChange={setProduct} />
              </div>

              {tab === "basket" ? (
                <>
                  <div className="px-5 pt-3 flex items-center justify-between">
                    <button type="button" onClick={() => setItems(() => [])} className="text-[13.5px] underline underline-offset-2">Clear all</button>
                    <label className="flex items-center gap-2 text-[13.5px]">Same qty
                      <Switch on={sameQty} label="Same quantity for every leg" onChange={(v) => { setSameQty(v); if (v && items.length) setItems((b) => b.map((x) => ({ ...x, lots: b[0].lots }))); }} />
                    </label>
                  </div>
                  <div className="px-4 pt-2 space-y-2.5">
                    {items.map((it, i) => {
                      const ml = leg(i);
                      const locked = sameQty && i > 0;
                      return (
                        <div key={it.c.symbol} className={`rounded-[16px] border px-3 py-3 ${it.side === "BUY" ? "border-[#bfe6d3]" : "border-[#f4c7c3]"}`}>
                          <div className="flex items-center gap-2">
                            <Segmented size="sm" items={[["BUY", "Buy"], ["SELL", "Sell"]]} value={it.side} onChange={(v) => update(i, (x) => ({ ...x, side: v }))} />
                            <div className="relative">
                              <button type="button" onClick={() => setExpMenu(expMenu === i ? null : i)} className="h-[32px] pl-3 pr-2 rounded-full border border-line flex items-center gap-1 text-[13px]">
                                {expiryLabel(it.c.expiry)} <ChevronDown size={14} />
                              </button>
                              {expMenu === i && (
                                <>
                                  <div className="fixed inset-0 z-40" onClick={() => setExpMenu(null)} />
                                  <div className="absolute z-50 top-[36px] left-0 w-[132px] max-h-[220px] overflow-y-auto rounded-[14px] bg-white shadow-float p-1">
                                    {expiries.map((e) => (
                                      <button key={e} type="button" onClick={() => { setExpMenu(null); void moveLeg(i, { expiry: e }); }}
                                              className={`w-full h-[34px] px-3 rounded-[10px] text-left text-[14px] ${e === it.c.expiry ? "bg-[#ececec]" : "hover:bg-soft"}`}>{expiryLabel(e)}</button>
                                    ))}
                                  </div>
                                </>
                              )}
                            </div>
                            <div className="ml-auto text-right leading-tight">
                              <div className="text-[11px] text-muted">LTP</div>
                              <div className="text-[14px]">{ml?.ltp ?? ltpOf(it.c) ?? "—"}</div>
                            </div>
                            <button type="button" aria-label="Remove leg" onClick={() => setItems((b) => b.filter((_, k) => k !== i))} className="h-8 w-7 -mr-1 grid place-items-center text-muted"><X size={17} /></button>
                          </div>
                          <div className="mt-2.5 flex items-center gap-2 flex-wrap">
                            <Segmented size="sm" items={[["CE", "Call"], ["PE", "Put"]]} value={it.c.kind} onChange={(v) => void moveLeg(i, { kind: v })} />
                            <Stepper label="strike" value={strikeLabel(it.c.strike)} onMinus={() => void moveLeg(i, { step: -1 })} onPlus={() => void moveLeg(i, { step: 1 })} />
                            <Stepper label="quantity" disabled={locked} value={String(it.lots * it.c.lot_size)} sub={`${it.lots} lot${it.lots > 1 ? "s" : ""}`}
                                     onMinus={() => setLots(i, it.lots - 1)} onPlus={() => setLots(i, it.lots + 1)} />
                          </div>
                          {ml && (
                            <div className="mt-2.5 flex items-center justify-between gap-2 text-[12px]">
                              <span className={`h-[20px] px-2 rounded-full leading-[20px] ${HEDGE_CLS[ml.hedge]}`}>
                                {ml.hedge_label}{ml.hedge === "PARTIAL" ? ` · ${ml.covered_qty}/${ml.quantity}` : ml.hedge === "HEDGE" && ml.covered_qty ? ` · covers ${ml.covered_qty}` : ""}
                              </span>
                              <span className="text-muted">Margin alone <span className="text-ink">{rupees0(Number(ml.individual_margin))}</span></span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="px-5 pt-4">
                  {pay ? (
                    <>
                      <div className="rounded-[16px] border border-line p-3">
                        <PayoffChart curve={pay.curve} w={360} h={150} spot={pay.spot} breakevens={pay.breakevens} />
                        <div className="mt-1 flex justify-between text-[11px] text-muted"><span>{Math.round(pay.curve[0][0]).toLocaleString("en-IN")}</span><span>P&amp;L at expiry {expiryLabel(pay.expiry)}</span><span>{Math.round(pay.curve[pay.curve.length - 1][0]).toLocaleString("en-IN")}</span></div>
                      </div>
                      <div className="mt-3 grid grid-cols-2 gap-y-2 text-[13px]">
                        <span className="text-muted">Breakeven</span><span className="text-right">{pay.breakevens.length ? pay.breakevens.map((b) => b.toLocaleString("en-IN", { maximumFractionDigits: 1 })).join(" · ") : "—"}</span>
                        <span className="text-muted">Spot · IV used</span><span className="text-right">{pay.spot.toLocaleString("en-IN")} · {pay.iv}%</span>
                      </div>
                      {pay.mixed_expiry && <div className="mt-2 text-[11.5px] text-muted">Legs expiring later are valued at their intrinsic value on {expiryLabel(pay.expiry)}.</div>}
                    </>
                  ) : <div className="py-8 text-center text-[14px] text-muted">{loading ? "Calculating…" : "Payoff unavailable"}</div>}
                  {r && (
                    <div className="mt-4 rounded-[16px] bg-soft px-3 py-2.5 grid grid-cols-2 gap-y-1.5 text-[13px]">
                      <span className="text-muted">SPAN</span><span className="text-right">{money(r.span)}</span>
                      <span className="text-muted">Exposure</span><span className="text-right">{money(r.exposure)}</span>
                      <span className="text-muted">Option premium</span><span className="text-right">{money(r.premium)}</span>
                      <span className="text-muted">Margin without hedge</span><span className="text-right">{money(r.margin_without_hedge)}</span>
                      <span className="text-muted">Data</span><span className="text-right">{r.source === "NSE_SPAN" ? `NSE SPAN ${r.span_file.file ?? ""}` : "Estimate"}</span>
                    </div>
                  )}
                </div>
              )}

              {/* summary */}
              <div className="mx-4 mt-3 rounded-[16px] border border-line px-3 py-3">
                <div className="flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="text-[14.5px] font-medium truncate">{name}</div>
                    <div className="mt-2">{stats}</div>
                  </div>
                  {pay && tab === "basket" && <PayoffChart curve={pay.curve} w={76} h={38} />}
                </div>
                {r && r.hedge_benefit != null && (
                  <div className="mt-3 pt-2.5 border-t border-line grid grid-cols-2 gap-y-1 text-[13px]">
                    <span className="text-muted">Required margin</span><span className="text-right">{money(r.required_margin)}</span>
                    <span className="text-muted">Hedge benefit</span><span className="text-right text-up">{Number(r.hedge_benefit) > 0 ? `−${inr(r.hedge_benefit)}` : inr(0)}</span>
                    {r.margin_to_block !== r.required_margin && <><span className="text-muted">With your open positions</span><span className="text-right">{money(r.margin_to_block)}</span></>}
                  </div>
                )}
              </div>
              <div className="mt-3">{shortBanner}{statusNote}</div>
              {(err || placeErr) && <div className="px-4 py-2 text-[12.5px] text-sell">{placeErr || err}</div>}
              {footer(true)}
            </>
          )}
        </div>
      </Sheet>
    </>
  );
}
