/** The option chain screen (Option Chain tile): calls | strike | puts with OI (K), LTP, OI bars, the spot line, OI resistance / support,
 *  a calls-only / puts-only view, expiry menu, settings, and a basket to place several legs together. */
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChartLine, FlipVertical2, Minus, Plus, Settings, ShoppingBasket, X, Zap } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../contexts/AuthContext";
import { api } from "../services/api";
import { pnlClass } from "../utils/format";
import { useLiveRows } from "../utils/liveSocket";
import { uuid } from "../utils/uuid";
import OptionsAnalyticsSheet from "./OptionsAnalyticsSheet";
import { Segmented, Sheet, Switch } from "./ui";

export interface OptLeg {
  instrument_id: number; symbol: string; lot_size: number; token?: string; exchange: string;
  ltp: string | null; pct: string | null; prev_close: string | null; change: string | null; oi: number | null; oi_pct: number | null;
}
interface Row { strike: string; ce: OptLeg | null; pe: OptLeg | null }
interface Chain { spot: string | null; atm_strike: string | null; lot_size: number; rows: Row[] }
type Kind = "CE" | "PE";
export interface PickedLeg extends OptLeg { label: string; kind: Kind; strike: string }
interface BasketLeg { leg: PickedLeg; side: "BUY" | "SELL"; lots: number }

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const expiryText = (iso: string) => { const [, m, d] = iso.split("-").map(Number); return `${d} ${MON[m - 1]}`; };
const strikeText = (s: string) => { const n = Number(s); return Number.isInteger(n) ? String(n) : n.toFixed(2); };
/** the strike column: Indian digit grouping like the SAHI app (83,600 · 1,02,500) */
const strikeCell = (s: string) => { const n = Number(s); return n.toLocaleString("en-IN", { maximumFractionDigits: 2 }); };
const ltpText = (v: string | null) => (v == null ? "—" : Number(v).toFixed(2));
const pctText = (v: number | string | null | undefined) => (v == null || v === "" ? "—" : `${Math.round(Number(v))}%`);
const pctCls = (v: number | string | null | undefined) => (v == null ? "text-muted" : Number(v) < 0 ? "text-down" : "text-up");
function oiK(oi: number | null): string {
  if (oi == null) return "—";
  const k = oi / 1000;
  return k.toLocaleString("en-IN", { maximumFractionDigits: k < 10 ? 2 : k < 100 ? 1 : 0 });
}

const LIVE_STRIKES = 15;   // strikes on each side of ATM that get live ticks (2 legs each, under the 80 per-browser subscriptions)

interface Prefs { strikes: number; showPct: boolean }
const PREFS_KEY = "sahi.chain.v1";
function loadPrefs(): Prefs {
  try { return { strikes: 0, showPct: true, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") }; } catch { return { strikes: 0, showPct: true }; }
}

/** Basket switch: a dark knob with the basket icon; on = black track, knob on the right. */
function BasketSwitch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button role="switch" aria-checked={on} aria-label="Basket" onClick={() => onChange(!on)}
            className={`relative h-[26px] w-[40px] rounded-full border-[1.5px] border-ink transition-colors ${on ? "bg-ink" : "bg-transparent"}`}>
      <span className={`absolute top-[2px] h-[19px] w-[19px] rounded-full grid place-items-center transition-all duration-200 ${on ? "left-[17px] bg-white" : "left-[2px] bg-[#333]"}`}>
        <ShoppingBasket size={11} strokeWidth={2.4} color={on ? "#111" : "#fff"} />
      </span>
    </button>
  );
}

export default function OptionChainScreen({ underlying, title, spot, change: changeIn, pct: pctIn, prevClose = null, venue, expiries, onChart, onSearch, onTrade, onScalper }: {
  underlying: string; title: string; spot: number | null; change: number | null; pct: number | null; venue: string;
  /** the spot's previous close: without a change from the caller (an index), the day change is worked out from the live spot */
  prevClose?: number | null;
  expiries: string[]; onChart: () => void; onSearch: () => void;
  /** open the order panel for this contract */
  onTrade: (leg: PickedLeg, side: "BUY" | "SELL") => void;
  onScalper: () => void;
}) {
  const nav = useNavigate();
  const { accountId } = useAuth();
  const [expiry, setExpiry] = useState(expiries[0] ?? "");
  const [chain, setChain] = useState<Chain | null>(null);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"both" | "call" | "put">("both");
  const [menu, setMenu] = useState(false);
  const [settings, setSettings] = useState(false);
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const setPref = (p: Partial<Prefs>) => setPrefs((o) => { const n = { ...o, ...p }; try { localStorage.setItem(PREFS_KEY, JSON.stringify(n)); } catch { /* ignore */ } return n; });
  const [basketOn, setBasketOn] = useState(false);
  const [basket, setBasket] = useState<BasketLeg[]>([]);
  const [review, setReview] = useState(false);
  const [product, setProduct] = useState<"INTRADAY" | "NRML">("NRML");
  const [placing, setPlacing] = useState(false);
  const [results, setResults] = useState<{ label: string; ok: boolean; text: string }[] | null>(null);
  const [picked, setPicked] = useState<PickedLeg | null>(null);
  const [analytics, setAnalytics] = useState(false);
  useEffect(() => {
    if (!menu) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(false); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [menu]);

  useEffect(() => { if (!expiries.includes(expiry)) setExpiry(expiries[0] ?? ""); }, [expiries, expiry]);
  useEffect(() => {
    if (!expiry) return;
    let stop = false;
    setChain(null); setError("");
    const load = () => api<Chain>(`/api/derivatives/${underlying}/chain?expiry=${expiry}`)
      .then((c) => { if (!stop) { setChain(c); setError(""); } })
      .catch((e) => !stop && setError(e.message));
    load();
    const t = setInterval(load, 15000);
    return () => { stop = true; clearInterval(t); };
  }, [underlying, expiry]);

  // live ticks on the legs around ATM (a browser may follow 80 instruments); the far strikes refresh with the 15 s reload
  const flat = useMemo(() => {
    const all = chain?.rows ?? [];
    const i = all.findIndex((r) => r.strike === chain?.atm_strike);
    const mid = i < 0 ? Math.floor(all.length / 2) : i;
    return all.slice(Math.max(0, mid - LIVE_STRIKES), mid + LIVE_STRIKES + 1).flatMap((r) => [r.ce, r.pe]).filter((l): l is OptLeg => !!l);
  }, [chain]);
  const liveFlat = useLiveRows(flat);
  const live = useMemo(() => new Map(liveFlat.map((l) => [l.symbol, l])), [liveFlat]);

  const spotNow = spot ?? (chain?.spot != null ? Number(chain.spot) : null);
  const change = changeIn ?? (spotNow != null && prevClose ? spotNow - prevClose : null);
  const pct = pctIn ?? (change != null && prevClose ? (change / prevClose) * 100 : null);
  const rows = useMemo(() => {
    const all = chain?.rows ?? [];
    if (!prefs.strikes || !chain?.atm_strike) return all;
    const i = all.findIndex((r) => r.strike === chain.atm_strike);
    return i < 0 ? all : all.slice(Math.max(0, i - prefs.strikes), i + prefs.strikes + 1);
  }, [chain, prefs.strikes]);
  const maxOi = Math.max(1, ...rows.flatMap((r) => [r.ce?.oi ?? 0, r.pe?.oi ?? 0]));
  // OI resistance / support: the biggest call / put OI within ATM +/- 2 strikes (same rule as Options analytics)
  const ai = rows.findIndex((r) => r.strike === chain?.atm_strike);
  const band = ai < 0 ? rows : rows.slice(Math.max(0, ai - 2), ai + 3);
  const resistance = band.reduce<Row | null>((b, r) => ((r.ce?.oi ?? 0) > (b?.ce?.oi ?? 0) ? r : b), null)?.strike;
  const support = band.reduce<Row | null>((b, r) => ((r.pe?.oi ?? 0) > (b?.pe?.oi ?? 0) ? r : b), null)?.strike;
  // Max Pain: the expiry price at which option buyers' total payout (call + put OI x intrinsic value) is smallest, over the whole chain
  const maxPain = useMemo(() => {
    const legs = (chain?.rows ?? []).map((r) => ({ k: Number(r.strike), ce: r.ce?.oi ?? 0, pe: r.pe?.oi ?? 0 }));
    if (!legs.some((l) => l.ce || l.pe)) return undefined;
    let best: { strike: string; pain: number } | undefined;
    for (const [i, at] of legs.entries()) {
      let pain = 0;
      for (const l of legs) pain += l.ce * Math.max(0, at.k - l.k) + l.pe * Math.max(0, l.k - at.k);
      if (!best || pain < best.pain) best = { strike: chain!.rows[i].strike, pain };
    }
    return best?.strike;
  }, [chain]);
  // the spot line goes after the last strike below the spot
  const spotAfter = spotNow != null ? rows.reduce((at, r, i) => (Number(r.strike) <= spotNow ? i : at), -1) : null;

  // open centred on the spot line (once per expiry)
  const spotRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const centred = useRef("");
  useLayoutEffect(() => {
    const key = `${expiry}:${mode}:${prefs.strikes}`;
    const box = boxRef.current, line = spotRef.current;
    if (chain && box && line && centred.current !== key) {
      centred.current = key;
      box.scrollTop = line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2;
    }
  }, [chain, expiry, mode, prefs.strikes]);

  const pick = (l: OptLeg, strike: string, kind: Kind) => {
    const leg: PickedLeg = { ...(live.get(l.symbol) ?? l), strike, kind, label: `${underlying} ${expiryText(expiry)} ${strikeText(strike)} ${kind}` };
    if (basketOn) {
      setBasket((b) => (b.some((x) => x.leg.symbol === l.symbol) ? b.filter((x) => x.leg.symbol !== l.symbol) : [...b, { leg, side: "BUY", lots: 1 }]));
      return;
    }
    setPicked(leg);
  };
  const inBasket = (sym: string) => basket.find((x) => x.leg.symbol === sym);

  const placeBasket = async () => {
    if (!accountId || !basket.length) return;
    setPlacing(true);
    const out: { label: string; ok: boolean; text: string }[] = [];
    for (const b of basket) {
      try {
        const r = await api<{ status: string; reject_reason: string | null }>(`/api/accounts/${accountId}/orders`, {
          method: "POST",
          json: { symbol: b.leg.symbol, exchange: b.leg.exchange, side: b.side, order_type: "MARKET", product, validity: "DAY",
                  quantity: b.lots * b.leg.lot_size, idempotency_key: uuid() },
        });
        out.push({ label: `${b.side} ${b.leg.label}`, ok: r.status !== "REJECTED", text: r.reject_reason ?? r.status });
      } catch (e) {
        out.push({ label: `${b.side} ${b.leg.label}`, ok: false, text: (e as Error).message });
      }
    }
    setResults(out);
    setPlacing(false);
    if (out.every((o) => o.ok)) setBasket([]);
  };

  /* ------------------------------------------------ cells */
  const legCells = (l: OptLeg | null, strike: string, kind: Kind, side: "left" | "right", cols: "both" | "single") => {
    const lv = l ? live.get(l.symbol) ?? l : null;
    const bar = lv?.oi ? Math.max(1.5, (lv.oi / maxOi) * 90) : 0;
    const bk = lv ? inBasket(lv.symbol) : undefined;
    const ltp = (
      <div key="ltp" className="relative h-full flex flex-col items-center justify-center">
        <div className="text-[14.5px] lg:text-[17px] leading-[1.15]">{ltpText(lv?.ltp ?? null)}</div>
        {prefs.showPct && <div className={`text-[12px] lg:text-[14px] leading-tight ${pctCls(lv?.pct)}`}>{lv ? pctText(lv.pct) : ""}</div>}
        {/* OI bar under the LTP, from the strike column outwards */}
        {bar > 0 && <span className={`absolute bottom-[3px] h-[2px] ${kind === "CE" ? "bg-[#f2d6d2]" : "bg-[#b3cdc2]"} ${side === "left" ? "right-0" : "left-0"}`}
                          style={{ width: `${bar}%` }} />}
      </div>
    );
    const oi = (
      <div key="oi" className="h-full flex flex-col items-center justify-center">
        <div className="text-[14.5px] lg:text-[17px] leading-[1.15]">{oiK(lv?.oi ?? null)}</div>
        {prefs.showPct && <div className={`text-[12px] lg:text-[14px] leading-tight ${pctCls(lv?.oi_pct)}`}>{lv ? pctText(lv.oi_pct) : ""}</div>}
      </div>
    );
    const cells = cols === "both" && side === "left" ? [oi, ltp] : [ltp, oi];
    return (
      <button disabled={!l} onClick={() => l && pick(l, strike, kind)}
              className={`relative ${cols === "both" ? "col-span-2" : "col-span-2"} grid grid-cols-2 h-full text-center transition-colors active:bg-soft disabled:active:bg-transparent ${bk ? "bg-[#f1f1f1]" : "enabled:hover:bg-soft"}`}>
        {cells}
        {bk && <span className={`absolute top-1.5 ${side === "left" ? "left-1.5" : "right-1.5"} h-[18px] min-w-[18px] px-1 rounded-[5px] text-[11px] font-medium text-white grid place-items-center ${bk.side === "BUY" ? "bg-buy" : "bg-sell"}`}>
          {bk.side === "BUY" ? "B" : "S"}{bk.lots > 1 ? bk.lots : ""}</span>}
      </button>
    );
  };

  const tagsOf = (strike: string) => [
    ...(strike === maxPain ? [{ label: "Max Pain", cls: "bg-[#fcdcae] text-[#7a5212]" }] : []),
    ...(strike === resistance ? [{ label: "OI resistance", cls: "bg-[#ffe9e5] text-[#c23b3b]" }] : []),
    ...(strike === support ? [{ label: "OI support", cls: "bg-[#ddf3e7] text-[#16865c]" }] : []),
  ];
  const oiTags = (tags: { label: string; cls: string }[]) => tags.length > 0 && (
    <span className="absolute inset-x-0 bottom-[4px] z-[2] flex flex-col items-center gap-[2px] pointer-events-none">
      {tags.map((t) => <span key={t.label} className={`h-[15px] lg:h-[17px] px-[5px] lg:px-[7px] rounded-full whitespace-nowrap text-[10.5px] lg:text-[11.5px] leading-[15px] lg:leading-[17px] ${t.cls}`}>{t.label}</span>)}
    </span>
  );

  const both = mode === "both";
  const grid = both ? "grid-cols-[1fr_1fr_88px_1fr_1fr] lg:grid-cols-[1fr_1fr_120px_1fr_1fr]" : "grid-cols-[88px_1fr_1fr] lg:grid-cols-[120px_1fr_1fr]";
  const spotPill = spotNow != null && (
    <span className="inline-flex items-center gap-1.5 h-[26px] px-[10px] rounded-full bg-[#101010] text-white text-[12.5px] lg:text-[14px] shadow-float whitespace-nowrap">
      {spotNow.toFixed(2)}
      {change != null && pct != null && <span className={change < 0 ? "text-[#ff7b7b]" : "text-[#55efb0]"}>{change > 0 ? "+" : ""}{change.toFixed(2)} ({Math.abs(pct).toFixed(2)}%)</span>}
    </span>
  );

  return (
    <div className="h-[100dvh] lg:h-[calc(100dvh-120px)] flex flex-col bg-[#e8e8e8] lg:bg-transparent">
      {/* header */}
      <div className="shrink-0 bg-[#e8e8e8] lg:bg-transparent flex items-center gap-1 px-3 lg:px-0 h-[64px]">
        <button aria-label="Back" className="h-10 w-10 grid place-items-center rounded-full active:bg-black/5 lg:hidden" onClick={() => (history.length > 1 ? nav(-1) : onChart())}>
          <ChevronLeft size={28} strokeWidth={1.8} />
        </button>
        <div className="flex-1 min-w-0 overflow-hidden">
          <div className="flex items-center gap-2">
            <button onClick={onSearch} className="text-[16px] lg:text-[22px] underline underline-offset-2 lg:underline-offset-4 decoration-1 truncate">{title}</button>
            <button aria-label="Chart" onClick={onChart} className="h-7 w-7 grid place-items-center -my-1 rounded-full transition-colors hover:bg-black/5"><ChartLine size={19} strokeWidth={1.8} /></button>
          </div>
          <div className="flex items-baseline gap-1.5 whitespace-nowrap">
            <span className="text-[15.5px] lg:text-[19px] font-medium">{spotNow != null ? spotNow.toFixed(2) : "—"}</span>
            {change != null && pct != null && <span className={`text-[11.5px] lg:text-[16px] font-medium ${pnlClass(change)}`}>{change > 0 ? "+" : ""}{change.toFixed(2)} ({Math.abs(pct).toFixed(2)}%)</span>}
            <span className="text-[12px] lg:text-[16px] text-ink">{venue}</span>
          </div>
        </div>
        <div className="shrink-0 flex items-center gap-2 pr-1">
          <span className="text-[14px] lg:text-[17px]">Basket</span>
          <BasketSwitch on={basketOn} onChange={(v) => { setBasketOn(v); if (!v) setBasket([]); }} />
        </div>
      </div>

      {/* Options analytics · Options Scalper */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 lg:px-0 pt-1 pb-2">
        <button onClick={() => setAnalytics(true)} className="shrink-0 whitespace-nowrap h-[33px] px-4 rounded-full bg-white flex items-center gap-2.5 text-[12.5px] lg:text-[16px] press lg:border lg:border-line lg:hover:border-[#cfcfcf]">
          <span className="h-[9px] w-[9px] rounded-full bg-[#d93636]" /> Options analytics
        </button>
        <button onClick={onScalper} className="shrink-0 whitespace-nowrap h-[33px] px-3.5 rounded-full bg-white flex items-center gap-2 text-[12.5px] lg:text-[16px] press lg:border lg:border-line lg:hover:border-[#cfcfcf]">
          <span className="h-[20px] w-[20px] rounded-[5px] grid place-items-center bg-[#7a1149]"><Zap size={12} strokeWidth={2.4} color="#fff" /></span> Options Scalper
        </button>
      </div>

      {/* the chain */}
      <div className="flex-1 min-h-0 flex flex-col mx-1 lg:mx-0 bg-white rounded-t-[20px] lg:rounded-[20px] lg:border lg:border-line overflow-hidden">
        <div className="shrink-0 relative flex items-center justify-between gap-2 px-4 h-[54px]">
          {both ? (
            <>
              <button onClick={() => setMode("call")} className="h-[27px] pl-1.5 pr-3 rounded-full border border-line flex items-center gap-1 text-[11.5px] lg:text-[14px] whitespace-nowrap transition-colors hover:border-[#cfcfcf]">
                <ChevronLeft size={16} strokeWidth={2} /> CALL
              </button>
              <div className="flex items-center gap-2.5">
                <button onClick={() => setMenu(!menu)} className="h-[27px] pl-3.5 pr-2.5 rounded-full border border-line flex items-center gap-1.5 text-[12.5px] lg:text-[14.5px] whitespace-nowrap transition-colors hover:border-[#cfcfcf]">
                  {expiry ? expiryText(expiry) : "—"} <ChevronDown size={16} strokeWidth={1.8} />
                </button>
                <button aria-label="Option chain settings" onClick={() => setSettings(true)} className="h-[25px] w-[25px] rounded-full border border-line grid place-items-center transition-colors hover:border-[#cfcfcf]"><Settings size={15} strokeWidth={1.8} /></button>
              </div>
              <button onClick={() => setMode("put")} className="h-[27px] pl-3 pr-1.5 rounded-full border border-line flex items-center gap-1 text-[11.5px] lg:text-[14px] whitespace-nowrap transition-colors hover:border-[#cfcfcf]">
                PUT <ChevronRight size={16} strokeWidth={2} />
              </button>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2.5">
                <button onClick={() => setMenu(!menu)} className="h-[27px] pl-3.5 pr-2.5 rounded-full border border-line flex items-center gap-1.5 text-[12.5px] lg:text-[14.5px] whitespace-nowrap transition-colors hover:border-[#cfcfcf]">
                  {expiry ? expiryText(expiry) : "—"} <ChevronDown size={16} strokeWidth={1.8} />
                </button>
                <button aria-label="Option chain settings" onClick={() => setSettings(true)} className="h-[25px] w-[25px] rounded-full border border-line grid place-items-center transition-colors hover:border-[#cfcfcf]"><Settings size={15} strokeWidth={1.8} /></button>
              </div>
              <button onClick={() => setMode("both")} className="flex-1 min-w-0 flex items-center justify-center gap-2 text-[11.5px] lg:text-[14px] whitespace-nowrap">
                SHOWING {mode === "call" ? "CALL" : "PUT"} OPTIONS <X size={18} strokeWidth={1.8} />
              </button>
            </>
          )}
          {menu && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setMenu(false)} />
              <div className={`absolute top-[46px] z-50 w-[192px] rounded-[18px] bg-white shadow-float p-1.5 animate-fade ${both ? "left-1/2 -translate-x-[38%]" : "left-4"}`}>
                {expiries.map((e) => (
                  <button key={e} onClick={() => { setExpiry(e); setMenu(false); }}
                          className={`w-full h-[37px] px-3 rounded-[12px] flex items-center justify-between text-[16px] ${e === expiry ? "bg-[#ececec]" : "hover:bg-soft active:bg-soft"}`}>
                    {expiryText(e)}{e === expiry && <Check size={18} strokeWidth={1.8} />}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        {/* column heads */}
        <div className={`shrink-0 grid ${grid} h-[39px] border-y border-line text-[11.5px] lg:text-[15px] text-black bg-white`}>
          {both && <><span className="grid place-items-center">OI (K)</span><span className="grid place-items-center">LTP</span></>}
          <button onClick={() => setMode(both ? "call" : "both")} className={`bg-[#fafafa] flex items-center justify-center gap-1.5 border-r border-[#e0dfe1] ${both ? "border-l" : ""}`}>
            Strike <FlipVertical2 size={15} strokeWidth={1.8} />
          </button>
          <span className="grid place-items-center">LTP</span><span className="grid place-items-center">OI (K)</span>
        </div>

        <div ref={boxRef} className={`flex-1 min-h-0 overflow-y-auto overscroll-contain ${basket.length ? "pb-24 lg:pb-0" : ""}`}>
        {error && <div className="px-4 py-6 text-[14px] text-down" role="alert">{error}</div>}
        {!chain && !error && <div className="p-4 space-y-3">{Array.from({ length: 8 }, (_, i) => <div key={i} className="skeleton h-10" />)}</div>}

        {chain && rows.map((r, i) => (
          <Fragment key={r.strike}>
            {spotAfter === -1 && i === 0 && <SpotLine refEl={spotRef} grid={grid} both={both} pill={spotPill} />}
            <div className={`grid ${grid} h-[60px] lg:h-[58px]`}>
              {both && legCells(r.ce, r.strike, "CE", "left", "both")}
              {(() => {
                const tags = tagsOf(r.strike);
                return (
                  <div className={`relative bg-[#fafafa] border-r border-[#e0dfe1] ${both ? "border-l" : ""} grid place-items-center text-[14px] lg:text-[17px] font-medium`}>
                    <span className={tags.length > 1 ? "-translate-y-[14px]" : ""}>{strikeCell(r.strike)}</span>
                    {oiTags(tags)}
                  </div>
                );
              })()}
              {both ? legCells(r.pe, r.strike, "PE", "right", "both") : legCells(mode === "call" ? r.ce : r.pe, r.strike, mode === "call" ? "CE" : "PE", "right", "single")}
            </div>
            {spotAfter === i && <SpotLine refEl={spotRef} grid={grid} both={both} pill={spotPill} />}
          </Fragment>
        ))}
        {chain && rows.length === 0 && <div className="py-10 text-center text-muted text-[14px]">No strikes for this expiry.</div>}
        </div>
      </div>


      {/* basket bar */}
      {basketOn && basket.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 bg-white border-t border-line px-4 pt-3 pb-[calc(12px+env(safe-area-inset-bottom))] flex items-center gap-3 lg:static lg:mt-3 lg:rounded-2xl lg:border">
          <div className="flex-1 min-w-0">
            <div className="text-[16px] font-medium">Basket · {basket.length} {basket.length === 1 ? "leg" : "legs"}</div>
            <div className="text-[13px] text-muted truncate">{basket.map((b) => `${b.side === "BUY" ? "B" : "S"} ${strikeText(b.leg.strike)} ${b.leg.kind}`).join(" · ")}</div>
          </div>
          <button className="btn h-12 px-7 text-[16px] text-white bg-ink" onClick={() => { setResults(null); setReview(true); }}>Review</button>
        </div>
      )}

      <OptionsAnalyticsSheet open={analytics} onClose={() => setAnalytics(false)} underlying={underlying} expiry={expiry} />

      {/* a contract tapped outside basket mode */}
      <Sheet open={!!picked} onClose={() => setPicked(null)} label="Option contract">
        {picked && (() => {
          const lv = live.get(picked.symbol) ?? picked;
          return (
            <div className="px-5 lg:px-6 pb-[calc(20px+env(safe-area-inset-bottom))]">
              <div className="pt-3 text-[19px] lg:text-[21px] font-medium">{picked.label}</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-[17px] tabular-nums">{ltpText(lv.ltp)}</span>
                {lv.change != null && lv.pct != null && <span className={`text-[14.5px] tabular-nums ${pnlClass(lv.change)}`}>{Number(lv.change) > 0 ? "+" : ""}{Number(lv.change).toFixed(2)} ({Math.abs(Number(lv.pct)).toFixed(2)}%)</span>}
              </div>
              <div className="mt-4 grid grid-cols-3 gap-3 text-[13.5px]">
                <div><div className="text-muted">OI (K)</div><div className="text-[15.5px] mt-0.5 tabular-nums">{oiK(lv.oi)}</div></div>
                <div><div className="text-muted">OI change</div><div className={`text-[15.5px] mt-0.5 tabular-nums ${pctCls(lv.oi_pct)}`}>{pctText(lv.oi_pct)}</div></div>
                <div className="text-right"><div className="text-muted">Lot size</div><div className="text-[15.5px] mt-0.5 tabular-nums">{picked.lot_size}</div></div>
              </div>
              <div className="mt-6 grid grid-cols-2 gap-3">
                <button className="btn h-12 text-[16.5px] text-white bg-buy" onClick={() => { setPicked(null); onTrade(picked, "BUY"); }}>Buy</button>
                <button className="btn h-12 text-[16.5px] text-white bg-sell" onClick={() => { setPicked(null); onTrade(picked, "SELL"); }}>Sell</button>
              </div>
            </div>
          );
        })()}
      </Sheet>

      {/* basket review */}
      <Sheet open={review} onClose={() => setReview(false)} label="Basket">
        <div className="px-5 lg:px-6 pb-[calc(20px+env(safe-area-inset-bottom))]">
          <h2 className="font-serif text-[24px] lg:text-[28px] text-center pt-3 pb-3">Basket</h2>
          {basket.map((b, i) => (
            <div key={b.leg.symbol} className="py-3.5 border-b border-line">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[15.5px] truncate">{b.leg.label}</div>
                  <div className="text-[13px] text-muted">LTP {ltpText((live.get(b.leg.symbol) ?? b.leg).ltp)} · {b.lots * b.leg.lot_size} qty</div>
                </div>
                <button aria-label="Remove" className="h-8 w-8 grid place-items-center text-muted" onClick={() => setBasket(basket.filter((_, k) => k !== i))}><X size={18} /></button>
              </div>
              <div className="mt-2.5 flex items-center justify-between gap-3">
                <Segmented size="sm" items={[["BUY", "Buy"], ["SELL", "Sell"]]} value={b.side}
                           onChange={(v) => setBasket(basket.map((x, k) => (k === i ? { ...x, side: v } : x)))} />
                <div className="flex items-center gap-2">
                  <button aria-label="Fewer lots" className="icon-btn-grey" onClick={() => setBasket(basket.map((x, k) => (k === i ? { ...x, lots: Math.max(1, x.lots - 1) } : x)))}><Minus size={16} /></button>
                  <span className="w-14 text-center text-[15px] tabular-nums">{b.lots} lot{b.lots > 1 ? "s" : ""}</span>
                  <button aria-label="More lots" className="icon-btn-grey" onClick={() => setBasket(basket.map((x, k) => (k === i ? { ...x, lots: x.lots + 1 } : x)))}><Plus size={16} /></button>
                </div>
              </div>
            </div>
          ))}
          {basket.length > 0 && (
            <div className="flex items-center justify-between gap-4 py-4">
              <span className="text-[15.5px]">Product</span>
              <Segmented size="sm" tone="light" items={[["INTRADAY", "Intraday"], ["NRML", "Carry forward"]]} value={product} onChange={setProduct} />
            </div>
          )}
          {results && (
            <div className="space-y-1.5 py-2">
              {results.map((r, k) => <div key={k} className={`text-[13.5px] ${r.ok ? "text-up" : "text-down"}`}>{r.label}: {r.text}</div>)}
            </div>
          )}
          {basket.length > 0
            ? <button disabled={placing} className="btn w-full h-12 mt-2 text-[16px] text-white bg-ink" onClick={placeBasket}>
                {placing ? "Placing…" : `Place ${basket.length} market order${basket.length > 1 ? "s" : ""}`}</button>
            : <div className="py-6 text-center text-muted text-[14px]">{results ? "Basket placed." : "Tap option prices with Basket on to add legs."}</div>}
        </div>
      </Sheet>

      <Sheet open={settings} onClose={() => setSettings(false)} label="Option chain settings">
        <div className="px-5 lg:px-6 pb-[calc(20px+env(safe-area-inset-bottom))]">
          <h2 className="font-serif text-[24px] lg:text-[28px] text-center pt-3 pb-3">Settings</h2>
          <div className="flex items-center justify-between gap-4 py-4 border-b border-line">
            <span className="text-[16px]">Strikes around ATM</span>
            <Segmented size="sm" tone="light" items={[["5", "5"], ["10", "10"], ["20", "20"], ["0", "All"]]} value={String(prefs.strikes)} onChange={(v) => setPref({ strikes: Number(v) })} />
          </div>
          <div className="flex items-center justify-between gap-4 py-4">
            <div><div className="text-[16px]">Show % change</div><div className="text-[13px] text-muted mt-0.5">LTP change and OI change under each value</div></div>
            <Switch on={prefs.showPct} onChange={(v) => setPref({ showPct: v })} label="Show % change" />
          </div>
        </div>
      </Sheet>
    </div>
  );
}

/** The black line at the spot price with the price pill (centred on the strike column, or at the left in a one-sided view). */
function SpotLine({ refEl, grid, both, pill }: { refEl: React.RefObject<HTMLDivElement | null>; grid: string; both: boolean; pill: React.ReactNode }) {
  return (
    <div ref={refEl} className={`relative grid ${grid} h-[53px] lg:h-[48px]`}>
      {both && <><span /><span /></>}
      <span />
      <span /><span />
      <span className="absolute inset-x-0 top-1/2 border-t border-ink" />
      <span className={`absolute top-1/2 -translate-y-1/2 z-[3] ${both ? "left-1/2 -translate-x-1/2" : "left-4"}`}>{pill}</span>
    </div>
  );
}
