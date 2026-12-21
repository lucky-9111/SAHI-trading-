/** Options Scalper: the underlying and one option (or a call and a put) charted one above the other, with quick Buy / Sell,
 *  a timer to the close, today's P&L, and sheets for positions, orders, funds, super alerts, top options and scalper settings. */
import {
  AlarmClock, ChevronRight, ChevronsUpDown, ChevronDown, CirclePlay, CircleHelp, EllipsisVertical, Link2, ListFilter, Minus, Plus, Presentation,
  RefreshCcw, Rows2, SlidersHorizontal, Trash2, X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import ChartView from "../charts/ChartView";
import type { PriceLine } from "../charts/CandleChart";
import type { OptLeg } from "../components/OptionChainScreen";
import { Segmented, Sheet, Switch } from "../components/ui";
import { useAuth } from "../contexts/AuthContext";
import { api } from "../services/api";
import { inr, parseTime, pnlClass } from "../utils/format";
import { useLiveLtps, useLiveRows } from "../utils/liveSocket";
import { useMarketStatus } from "../utils/marketStatus";
import { displayName } from "../utils/names";
import { uuid } from "../utils/uuid";

interface Fno { underlying: string; is_index: boolean; spot: string | null; chart_symbol: string; chart_exchange: string; lot_size: number; option_expiries: string[]; spot_token?: string | null }
/** A commodity (MCX, or NSE commodities: NCOM) is priced by its near-month future and trades in the commodity session. */
const commodityOf = (f: Fno | null) => !!f && (f.chart_exchange === "MCX" || f.chart_exchange === "NCOM");
interface ChainLeg extends OptLeg { volume?: number | null }
interface Chain { spot: string | null; atm_strike: string | null; lot_size: number; rows: { strike: string; ce: ChainLeg | null; pe: ChainLeg | null }[] }
interface Quote { symbol: string; exchange: string; token?: string; name?: string | null; ltp: string | null; prev_close: string | null; change: string | null; pct: string | null }
interface Position { id: number; symbol: string; side: string; quantity: number; avg_price: string; ltp?: string | null; unrealized_pnl?: string | null; stop_loss?: string | null; target?: string | null; product: string }
interface Order { id: number; symbol: string; side: string; quantity: number; status: string; order_type: string; exec_price: string | null; limit_price: string | null; created_at: string; cancellable?: boolean }
interface Alert { id: string; key: string; label: string; op: "above" | "below"; price: number }
type Kind = "CE" | "PE";
type SheetName = "positions" | "orders" | "funds" | "alerts" | "alertForm" | "top" | "settings" | "defaults" | "layout" | "sync" | "picker";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const expiryText = (iso: string) => { const [, m, d] = iso.split("-").map(Number); return `${d} ${MON[m - 1]}`; };
const strikeText = (s: string) => { const n = Number(s); return Number.isInteger(n) ? String(n) : n.toFixed(2); };
const tfLabel = (tf: string) => (tf === "1M" ? "1mo" : tf);
const changeLine = (change: number | null, pct: number | null) =>
  change == null || pct == null ? "" : `${change > 0 ? "+" : ""}${change.toFixed(2)} (${Math.abs(pct).toFixed(2)}%)`;

interface Prefs {
  layout: "index" | "callput"; syncCross: boolean; syncTf: boolean; tfTop: string; tfBottom: string;
  lots: number; product: "INTRADAY" | "NRML"; slPts: string; tpPts: string; split: number;
}
const PREFS_KEY = "sahi.scalper.v1";
const DEFAULT_PREFS: Prefs = { layout: "index", syncCross: false, syncTf: false, tfTop: "10m", tfBottom: "5m", lots: 1, product: "INTRADAY", slPts: "", tpPts: "", split: 0.5 };
function loadPrefs(): Prefs { try { return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") }; } catch { return DEFAULT_PREFS; } }
const ALERTS_KEY = "sahi.alerts.v1";
function loadAlerts(): Alert[] { try { return JSON.parse(localStorage.getItem(ALERTS_KEY) ?? "[]"); } catch { return []; } }

/** Size of an element, kept up to date. */
function useHeight<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [h, setH] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setH(el.clientHeight));
    ro.observe(el); setH(el.clientHeight);
    return () => ro.disconnect();
  }, []);
  return [ref, h];
}

/** Time left in the F&O (or commodity) session. It ticks every second on its own, so the charts around it do not re-render with it. */
function SessionTimer({ exchange = "NFO" }: { exchange?: string }) {
  const session = useMarketStatus(exchange);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const left = session?.is_open && session.session_end ? Math.max(0, Math.floor((parseTime(session.session_end).getTime() - now) / 1000)) : null;
  return <>{left != null ? [Math.floor(left / 3600), Math.floor((left % 3600) / 60), left % 60].map((n) => String(n).padStart(2, "0")).join(":") : "Closed"}</>;
}

function Pill({ children, onClick, cls = "" }: { children: ReactNode; onClick?: () => void; cls?: string }) {
  return <button onClick={onClick} className={`shrink-0 h-[32px] px-4 rounded-full bg-panel text-[15px] whitespace-nowrap flex items-center gap-1.5 press ${onClick ? "hover:bg-[#f6f6f6] dark:hover:bg-[#222222]" : "cursor-default"} ${cls}`}>{children}</button>;
}
function RoundBtn({ children, onClick, label }: { children: ReactNode; onClick?: () => void; label: string }) {
  return <button aria-label={label} onClick={onClick} className="shrink-0 h-[32px] w-[32px] rounded-full bg-panel grid place-items-center press hover:bg-[#f6f6f6] dark:hover:bg-[#222222]">{children}</button>;
}
function SheetHead({ children }: { children: ReactNode }) {
  return <div className="px-4 pt-3 pb-3.5 border-b border-line text-[21px]">{children}</div>;
}
function SettingRow({ icon, title, sub, onClick }: { icon: ReactNode; title: string; sub: string; onClick: () => void }) {
  return (
    <button onClick={onClick} className="w-full flex items-center gap-4 px-4 py-4 text-left transition-colors hover:bg-soft active:bg-soft">
      <span className="shrink-0 w-7 grid place-items-center">{icon}</span>
      <span className="flex-1 min-w-0"><span className="block text-[17px]">{title}</span><span className="block text-[14.5px] text-muted leading-snug">{sub}</span></span>
      <ChevronRight size={20} strokeWidth={1.6} className="text-muted shrink-0" />
    </button>
  );
}

/** One chart card: title + price on the left, (link) + interval pill on the right, the "1 ⌄" lots pill over the chart. */
function ChartCard({ title, onTitle, extra, price, change, pct, right, chart, lots, onLots }: {
  title: ReactNode; onTitle: () => void; extra?: ReactNode; price: number | null; change: number | null; pct: number | null;
  right: ReactNode; chart: (h: number) => ReactNode; lots: number; onLots: (n: number) => void;
}) {
  const [box, h] = useHeight<HTMLDivElement>();
  const [open, setOpen] = useState(false);
  return (
    <div className="flex-1 min-h-0 min-w-0 bg-panel rounded-[20px] flex flex-col overflow-hidden">
      <div className="shrink-0 flex items-start justify-between gap-2 pl-6 pr-3 pt-3 pb-1">
        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <button onClick={onTitle} className="text-[16px] lg:text-[17px] underline underline-offset-4 decoration-1 truncate">{title}</button>
            {extra}
          </div>
          <div className="text-[15px] lg:text-[16px] tabular-nums whitespace-nowrap">
            {price != null ? price.toFixed(2) : "—"} <span className={change != null ? pnlClass(change) : ""}>{changeLine(change, pct)}</span>
          </div>
        </div>
        <div className="shrink-0 flex items-center gap-2 pt-0.5">{right}</div>
      </div>
      <div ref={box} className="relative flex-1 min-h-0">
        {h > 0 && chart(h)}
        <div className="absolute left-4 top-2 z-[6]">
          <button onClick={() => setOpen(!open)} className="h-[26px] pl-3 pr-2 rounded-full border border-line bg-panel flex items-center gap-1.5 text-[14.5px] transition-colors hover:border-[#cfcfcf] dark:hover:border-[#4a4a4a]" aria-label="Lots">
            {lots} <ChevronDown size={15} strokeWidth={1.8} />
          </button>
          {open && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
              <div className="absolute top-8 left-0 z-50 w-[92px] max-h-[220px] overflow-y-auto rounded-2xl bg-pop shadow-float py-1 animate-fade">
                {Array.from({ length: 20 }, (_, i) => i + 1).map((n) => (
                  <button key={n} onClick={() => { onLots(n); setOpen(false); }}
                          className={`w-full h-9 text-[15px] ${n === lots ? "bg-[#ececec] dark:bg-[#2a2a2a] font-medium" : "hover:bg-soft active:bg-soft"}`}>{n} {n === 1 ? "lot" : "lots"}</button>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function ScalperPage() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const symbol = (params.get("symbol") ?? "NIFTY").toUpperCase();
  const { accounts, accountId, refreshAccounts } = useAuth();
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const setP = useCallback((p: Partial<Prefs>) => setPrefs((o) => {
    const n = { ...o, ...p };
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(n)); } catch { /* ignore */ }
    return n;
  }), []);

  const [fno, setFno] = useState<Fno | null>(null);
  const [error, setError] = useState("");
  const [expiry, setExpiry] = useState("");
  const [chain, setChain] = useState<Chain | null>(null);
  const [strike, setStrike] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind>("CE");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [pnl, setPnl] = useState<number | null>(null);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [menu, setMenu] = useState<"top" | "bottom" | null>(null);
  const [landscape, setLandscape] = useState(false);
  const [lotsTop, setLotsTop] = useState(prefs.lots);
  const [lotsBottom, setLotsBottom] = useState(prefs.lots);
  const [cross, setCross] = useState<{ from: "top" | "bottom"; t: number | null } | null>(null);
  const [toast, setToast] = useState("");
  const say = (t: string) => { setToast(t); window.setTimeout(() => setToast(""), 3200); };
  const [busy, setBusy] = useState(false);
  const [scalpMode, setScalpMode] = useState<"market" | "limit">("market");
  const [limitPx, setLimitPx] = useState("");
  const [margins, setMargins] = useState<{ buy: number | null; sell: number | null }>({ buy: null, sell: null });
  const [result, setResult] = useState<{ ok: boolean; title: string; detail: string } | null>(null);
  const resultTimer = useRef<number | undefined>(undefined);
  const showResult = (ok: boolean, title: string, detail: string) => {
    setResult({ ok, title, detail });
    try { navigator.vibrate?.(ok ? [20, 40, 20] : 200); } catch { /* not supported */ }
    window.clearTimeout(resultTimer.current);
    resultTimer.current = window.setTimeout(() => setResult(null), 4500);
  };
  const [positions, setPositions] = useState<Position[] | null>(null);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [alerts, setAlerts] = useState<Alert[]>(loadAlerts);
  const [alertOn, setAlertOn] = useState<{ key: string; label: string; ltp: number | null } | null>(null);
  const [alertOp, setAlertOp] = useState<"above" | "below">("above");
  const [alertPrice, setAlertPrice] = useState("");
  const [topKind, setTopKind] = useState<Kind>("CE");

  // contracts
  useEffect(() => {
    let stop = false;
    setFno(null); setError("");
    api<Fno>(`/api/derivatives/${symbol}/expiries`).then((d) => {
      if (stop) return;
      setFno(d);
      setExpiry(d.option_expiries[0] ?? "");
      if (!d.option_expiries.length) setError(`${symbol} has no options to scalp`);
    }).catch((e) => !stop && setError(e.message));
    return () => { stop = true; };
  }, [symbol]);
  useEffect(() => {
    if (!expiry) return;
    let stop = false;
    // the scalper's strike picker and live legs stay on ATM +/- 15 (the full chain can be 400+ strikes)
    const load = () => api<Chain>(`/api/derivatives/${symbol}/chain?expiry=${expiry}&window=15`).then((c) => {
      if (stop) return;
      setChain(c);
      setStrike((s) => (s && c.rows.some((r) => r.strike === s) ? s : c.atm_strike ?? c.rows[Math.floor(c.rows.length / 2)]?.strike ?? null));
    }).catch(() => {});
    load();
    const t = setInterval(load, 15000);
    return () => { stop = true; clearInterval(t); };
  }, [symbol, expiry]);

  // underlying price: stock quote or index snapshot, polled; ticks on top
  useEffect(() => {
    if (!fno) return;
    let stop = false;
    const load = () => {
      if (document.hidden) return;
      if (commodityOf(fno)) {          // a commodity: its near-month future's snapshot (the price the chain is quoted around)
        api<{ ltp: number | null; prev_close: number | null }>(`/api/market/snapshot/${encodeURIComponent(fno.chart_symbol)}?exchange=${fno.chart_exchange}`).then((s) => {
          if (stop || s.ltp == null) return;
          const ch = s.prev_close ? s.ltp - s.prev_close : null;
          setQuote({ symbol, exchange: fno.chart_exchange, token: fno.spot_token ?? undefined, ltp: String(s.ltp), prev_close: s.prev_close != null ? String(s.prev_close) : null,
                     change: ch != null ? ch.toFixed(2) : null, pct: ch != null && s.prev_close ? ((ch / s.prev_close) * 100).toFixed(2) : null });
        }).catch(() => {});
      } else if (fno.is_index) {
        api<{ ltp: number | null; prev_close: number | null }>(`/api/market/snapshot/${symbol}?exchange=NSE`).then((s) => {
          if (stop || s.ltp == null) return;
          const ch = s.prev_close ? s.ltp - s.prev_close : null;
          setQuote({ symbol, exchange: fno.chart_exchange, ltp: String(s.ltp), prev_close: s.prev_close != null ? String(s.prev_close) : null,
                     change: ch != null ? ch.toFixed(2) : null, pct: ch != null && s.prev_close ? ((ch / s.prev_close) * 100).toFixed(2) : null });
        }).catch(() => {});
      } else {
        api<Quote>(`/api/market/quote/${fno.chart_symbol}?exchange=${fno.chart_exchange}`).then((q) => !stop && setQuote(q)).catch(() => {});
      }
    };
    load();
    const t = setInterval(load, 10000);
    return () => { stop = true; clearInterval(t); };
  }, [fno, symbol]);
  const [liveQuote] = useLiveRows(quote ? [quote] : []);

  // today's P&L, refreshed every 5 s
  const loadPnl = useCallback(() => {
    if (!accountId) return;
    api<{ pnl: { today: string | number } }>(`/api/accounts/${accountId}/dashboard`).then((d) => setPnl(Number(d.pnl.today))).catch(() => {});
  }, [accountId]);
  useEffect(() => { loadPnl(); const t = setInterval(loadPnl, 5000); return () => clearInterval(t); }, [loadPnl]);

  // keep open positions fresh so the chart can draw your entry / SL / target lines
  const loadPositions = useCallback(() => {
    if (!accountId) return;
    api<Position[]>(`/api/accounts/${accountId}/positions`).then(setPositions).catch(() => {});
  }, [accountId]);
  useEffect(() => { loadPositions(); const t = setInterval(loadPositions, 5000); return () => clearInterval(t); }, [loadPositions]);

  // your entry / SL / target drawn on a leg's chart; drag the SL or target line up/down to trail it (saved on release)
  const linesFor = useCallback((legSymbol: string): PriceLine[] =>
    (positions ?? []).filter((p) => p.symbol === legSymbol).flatMap((p): PriceLine[] => {
      const base = { side: p.side, qty: p.quantity, entry: Number(p.avg_price) };
      const pnl = p.unrealized_pnl != null ? ` · ${inr(p.unrealized_pnl, true)}` : "";
      return [
        { price: Number(p.avg_price), color: "#2563eb", title: `${p.side} ${p.quantity}${pnl}` },
        ...(p.stop_loss ? [{ price: Number(p.stop_loss), color: "#d33a3a", title: "SL", dashed: true, drag: { id: `sl:${p.id}`, label: "SL", ...base } }] : []),
        ...(p.target ? [{ price: Number(p.target), color: "#1a9a6b", title: "Target", dashed: true, drag: { id: `tg:${p.id}`, label: "Target", ...base } }] : []),
      ];
    }), [positions]);
  const onLineDrag = useCallback(async (id: string, level: number): Promise<boolean> => {
    const [k, pid] = id.split(":");
    if (!accountId) return false;
    try {
      await api(`/api/accounts/${accountId}/positions/${pid}`, { method: "PATCH", json: k === "sl" ? { stop_loss: level } : { target: level } });
      say(`${k === "sl" ? "Stop loss" : "Target"} moved to ${level.toFixed(2)}`);
      loadPositions();
      return true;
    } catch (e) { say((e as Error).message); return false; }
  }, [accountId, loadPositions]);  // eslint-disable-line react-hooks/exhaustive-deps

  // from-chart order: arm the trade chart, then a tap reports its price and opens the action menu
  const [arm, setArm] = useState(false);
  const [orderMenu, setOrderMenu] = useState<{ leg: ChainLeg; price: number } | null>(null);

  // the option legs on screen
  const row = chain?.rows.find((r) => r.strike === strike) ?? null;
  const legOf = (k: Kind) => (row ? (k === "CE" ? row.ce : row.pe) : null);
  const topLeg = prefs.layout === "callput" ? legOf("CE") : null;
  const bottomLeg = prefs.layout === "callput" ? legOf("PE") : legOf(kind);
  // the exchange's own symbol: an NSE commodity is kept as CRUDEOILNSE here (apart from MCX CRUDEOIL) but trades as CRUDEOIL
  const tradeSymbol = fno?.chart_exchange === "NCOM" ? symbol.replace(/NSE$/, "") : symbol;
  const legLabel = (l: ChainLeg | null) => (l && strike ? `${tradeSymbol} ${expiryText(expiry)} ${strikeText(strike)}` : "—");
  const legs = useMemo(() => [topLeg, bottomLeg].filter((l): l is ChainLeg => !!l), [topLeg, bottomLeg]);
  const liveLegs = useLiveRows(legs);
  const liveOf = (l: ChainLeg | null) => (l ? liveLegs.find((x) => x.symbol === l.symbol) ?? l : null);

  // live SPAN margin for the scalp leg (Buy and Sell), shown under the order buttons; debounced
  useEffect(() => {
    const leg = prefs.layout === "callput" ? null : bottomLeg;
    if (!accountId || !leg) { setMargins({ buy: null, sell: null }); return; }
    const qty = lotsBottom * leg.lot_size;
    let cancel = false;
    const t = window.setTimeout(() => {
      const one = (side: "BUY" | "SELL") =>
        api<{ required_margin: string | null; margin_to_block: string | null }>(`/api/accounts/${accountId}/basket/margin`, {
          method: "POST",
          json: { legs: [{ symbol: leg.symbol, exchange: leg.exchange, side, quantity: qty }], product: prefs.product },
        }).then((r) => { const v = Number(r.margin_to_block ?? r.required_margin); return Number.isFinite(v) ? v : null; }).catch(() => null);
      Promise.all([one("BUY"), one("SELL")]).then(([buy, sell]) => { if (!cancel) setMargins({ buy, sell }); });
    }, 400);
    return () => { cancel = true; window.clearTimeout(t); };
  }, [accountId, prefs.layout, prefs.product, bottomLeg?.symbol, bottomLeg?.lot_size, lotsBottom]);

  const isCommodity = commodityOf(fno);
  const tradeUrl = `/trade?symbol=${encodeURIComponent(symbol)}&exchange=${isCommodity ? fno!.chart_exchange : "NSE"}`;
  const underlyingName = fno ? (fno.is_index || isCommodity ? displayName(symbol) : liveQuote?.name ?? displayName(symbol)) : symbol;

  // super alerts: checked against live prices while the app is open (one-shot)
  const alertKeys = useMemo(() => alerts.map((a) => a.key), [alerts]);
  const alertLtps = useLiveLtps(alertKeys);
  useEffect(() => {
    const hit = alerts.filter((a) => { const p = alertLtps[a.key]; return p != null && (a.op === "above" ? p >= a.price : p <= a.price); });
    if (!hit.length) return;
    hit.forEach((a) => say(`Alert: ${a.label} is ${a.op} ${a.price.toFixed(2)} (now ${alertLtps[a.key].toFixed(2)})`));
    try { navigator.vibrate?.(200); } catch { /* not supported */ }
    const rest = alerts.filter((a) => !hit.includes(a));
    setAlerts(rest);
    try { localStorage.setItem(ALERTS_KEY, JSON.stringify(rest)); } catch { /* ignore */ }
  }, [alertLtps]);  // eslint-disable-line react-hooks/exhaustive-deps
  const saveAlerts = (list: Alert[]) => { setAlerts(list); try { localStorage.setItem(ALERTS_KEY, JSON.stringify(list)); } catch { /* ignore */ } };

  const openSheet = (s: SheetName) => {
    setSheet(s);
    if (!accountId) return;
    if (s === "positions") api<Position[]>(`/api/accounts/${accountId}/positions`).then(setPositions).catch(() => setPositions([]));
    if (s === "orders") api<Order[]>(`/api/accounts/${accountId}/orders`).then((r) => {
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      setOrders(r.filter((o) => parseTime(o.created_at).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) === today));
    }).catch(() => setOrders([]));
    if (s === "funds") refreshAccounts().catch(() => {});
  };

  const place = async (leg: ChainLeg | null, side: "BUY" | "SELL", lots: number, pre?: { price: number }) => {
    if (!accountId || !leg) return;
    const lv = liveOf(leg);
    const ltp = lv?.ltp != null ? Number(lv.ltp) : null;
    const sl = Number(prefs.slPts), tp = Number(prefs.tpPts);
    const dir = side === "BUY" ? 1 : -1;
    // from-chart pre-order: a BUY above (SELL below) the current price is a stop (SL-M on the trigger); otherwise a limit at that price
    let orderType = "MARKET"; let limitPrice: string | undefined; let triggerPrice: string | undefined;
    if (pre) {
      const isStop = ltp != null && (side === "BUY" ? pre.price >= ltp : pre.price <= ltp);
      if (isStop) { orderType = "SL-M"; triggerPrice = pre.price.toFixed(2); }
      else { orderType = "LIMIT"; limitPrice = pre.price.toFixed(2); }
    }
    setBusy(true);
    try {
      const r = await api<{ status: string; reject_reason: string | null; exec_price: string | null }>(`/api/accounts/${accountId}/orders`, {
        method: "POST",
        json: {
          symbol: leg.symbol, exchange: leg.exchange, side, order_type: orderType, product: prefs.product, validity: "DAY",
          quantity: lots * leg.lot_size, idempotency_key: uuid(),
          limit_price: limitPrice, trigger_price: triggerPrice,
          stop_loss: !pre && ltp != null && sl > 0 && ltp - dir * sl > 0 ? (ltp - dir * sl).toFixed(2) : undefined,
          target: !pre && ltp != null && tp > 0 && ltp + dir * tp > 0 ? (ltp + dir * tp).toFixed(2) : undefined,
        },
      });
      if (r.status === "REJECTED") {
        showResult(false, "Order rejected", r.reject_reason || "Broker rejected the order");
      } else {
        const filled = r.status === "COMPLETE" || r.status === "FILLED";
        const px = r.exec_price ? ` @ ${Number(r.exec_price).toFixed(2)}` : "";
        showResult(true, `${side} ${lots} lot${lots > 1 ? "s" : ""} ${filled ? "filled" : r.status.toLowerCase()}`, `${leg.symbol}${px}`);
      }
      loadPnl();
    } catch (e) {
      showResult(false, "Order failed", (e as Error).message);
    } finally { setBusy(false); }
  };

  // drag the handle between the charts to resize them
  const areaRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef(false);
  const onHandleMove = (e: React.PointerEvent) => {
    if (!dragRef.current || !areaRef.current) return;
    const r = areaRef.current.getBoundingClientRect();
    const f = landscape ? (e.clientX - r.left) / r.width : (e.clientY - r.top) / r.height;
    setP({ split: Math.min(0.8, Math.max(0.2, f)) });
  };

  const tfTop = prefs.tfTop, tfBottom = prefs.syncTf ? prefs.tfTop : prefs.tfBottom;
  const setTf = (which: "top" | "bottom", tf: string) => setP(prefs.syncTf ? { tfTop: tf, tfBottom: tf } : which === "top" ? { tfTop: tf } : { tfBottom: tf });
  const crossFor = (which: "top" | "bottom") => (prefs.syncCross && cross && cross.from !== which ? cross.t : undefined);
  const onCross = (which: "top" | "bottom") => (prefs.syncCross ? (t: number | null) => setCross({ from: which, t }) : undefined);
  const synced = prefs.syncCross || prefs.syncTf;

  const intervalPill = (which: "top" | "bottom") => (
    <button onClick={() => setMenu(which)}
            className={`h-[34px] pl-4 pr-3 rounded-full flex items-center gap-2 text-[16px] transition-colors ${menu === which ? "bg-ink text-onink" : "bg-[#ececec] dark:bg-[#2a2a2a]"}`}>
      {tfLabel(which === "top" ? tfTop : tfBottom)}<span className={`h-4 border-l ${menu === which ? "border-white/40" : "border-[#c8c8c8] dark:border-[#4a4a4a]"}`} /><ListFilter size={18} strokeWidth={1.8} />
    </button>
  );

  // the two cards
  const optCard = (which: "top" | "bottom", leg: ChainLeg | null, k: Kind, canToggle: boolean) => {
    const lv = liveOf(leg);
    const lots = which === "top" ? lotsTop : lotsBottom;
    return (
      <ChartCard key={which}
                 title={legLabel(leg)} onTitle={() => setSheet("picker")}
                 extra={<button onClick={() => canToggle && setKind(k === "CE" ? "PE" : "CE")} className="shrink-0 flex items-center gap-1 text-[16px]">
                   {k === "CE" ? "Call" : "Put"}{canToggle && <ChevronsUpDown size={16} strokeWidth={1.8} />}</button>}
                 price={lv?.ltp != null ? Number(lv.ltp) : null} change={lv?.change != null ? Number(lv.change) : null} pct={lv?.pct != null ? Number(lv.pct) : null}
                 right={intervalPill(which)} lots={lots} onLots={which === "top" ? setLotsTop : setLotsBottom}
                 chart={(h) => leg
                   ? <ChartView key={leg.symbol} symbol={leg.symbol} exchange={leg.exchange} height={h} variant="scalper" prefsKey={`sahi.scalper.chart.${which}`}
                                lines={linesFor(leg.symbol)} onLineDrag={onLineDrag}
                                orderArm={arm && which === "bottom"} onOrderPrice={(price) => { setArm(false); setOrderMenu({ leg, price }); }}
                                tf={which === "top" ? tfTop : tfBottom} onTf={(t) => setTf(which, t)} menuOpen={menu === which} onMenuClose={() => setMenu(null)}
                                crosshairAt={crossFor(which)} onCrosshair={onCross(which)} />
                   : <div className="h-full grid place-items-center text-muted text-[14px]">{chain ? "No contract at this strike" : "Loading option chain…"}</div>} />
    );
  };
  const underCard = fno && (
    <ChartCard key="top"
               title={underlyingName} onTitle={() => nav(tradeUrl)}
               price={liveQuote?.ltp != null ? Number(liveQuote.ltp) : fno.spot != null ? Number(fno.spot) : null}
               change={liveQuote?.change != null ? Number(liveQuote.change) : null} pct={liveQuote?.pct != null ? Number(liveQuote.pct) : null}
               right={<>
                 <button aria-label="Sync across charts" onClick={() => setSheet("sync")}
                         className={`h-[32px] w-[32px] rounded-full grid place-items-center ${synced ? "bg-ink text-onink" : "bg-[#e2e2e2] dark:bg-[#3a3a3a]"}`}><Link2 size={17} strokeWidth={1.9} /></button>
                 {intervalPill("top")}
               </>}
               lots={lotsTop} onLots={setLotsTop}
               chart={(h) => <ChartView key={fno.chart_symbol} symbol={fno.chart_symbol} exchange={fno.chart_exchange} height={h} variant="scalper" prefsKey="sahi.scalper.chart.top"
                                        tf={tfTop} onTf={(t) => setTf("top", t)} menuOpen={menu === "top"} onMenuClose={() => setMenu(null)}
                                        crosshairAt={crossFor("top")} onCrosshair={onCross("top")} />} />
  );

  const tradeLeg = prefs.layout === "callput" ? null : bottomLeg;
  const acct = accounts.find((a) => a.id === accountId);

  // Top Options: ATM, highest OI and highest volume of the chosen side
  const topRows = useMemo(() => {
    if (!chain) return [];
    const legsK = chain.rows.map((r) => ({ strike: r.strike, leg: topKind === "CE" ? r.ce : r.pe })).filter((x): x is { strike: string; leg: ChainLeg } => !!x.leg);
    const atm = legsK.find((x) => x.strike === chain.atm_strike);
    const maxBy = (f: (l: ChainLeg) => number) => legsK.reduce<typeof legsK[number] | undefined>((b, x) => (f(x.leg) > (b ? f(b.leg) : -1) ? x : b), undefined);
    type Item = { strike: string; leg: ChainLeg };
    const all: [string, Item | undefined][] = [["ATM", atm], ["Highest OI", maxBy((l) => l.oi ?? 0)], ["Highest Volume", maxBy((l) => l.volume ?? 0)]];
    return all.filter((x): x is [string, Item] => !!x[1]);
  }, [chain, topKind]);
  const topLegs = useMemo(() => topRows.map(([, x]) => x.leg), [topRows]);
  const liveTop = useLiveRows(topLegs);

  if (!accounts.length) return <div className="p-6 text-muted">Create a virtual portfolio on Home first.</div>;

  return (
    <div className="h-[100dvh] flex flex-col bg-[#e9e9e9] dark:bg-[#0b0b0b]">
      {/* header pills */}
      <div className="shrink-0 relative h-[64px] lg:h-[68px] pt-safe">
        <div className="h-full flex items-center gap-2 overflow-x-auto no-scrollbar pl-3 pr-16">
          <RoundBtn label="Close" onClick={() => (history.length > 1 ? nav(-1) : nav(tradeUrl))}><X size={22} strokeWidth={1.8} /></RoundBtn>
          <RoundBtn label="Rotate layout" onClick={() => setLandscape(!landscape)}><RefreshCcw size={18} strokeWidth={1.8} className={landscape ? "rotate-90" : ""} /></RoundBtn>
          <Pill cls="tabular-nums"><SessionTimer exchange={isCommodity ? "MCX" : "NFO"} /></Pill>
          <Pill onClick={() => openSheet("positions")}>P&amp;L <span className={pnl != null ? (pnl < 0 ? "text-down" : "text-up") : ""}>{pnl != null ? inr(pnl).replace(".00", "") : "—"}</span></Pill>
          <Pill onClick={() => openSheet("positions")}>Positions</Pill>
          <Pill onClick={() => openSheet("orders")}>Orders</Pill>
          <Pill onClick={() => openSheet("funds")}>Funds</Pill>
          <Pill onClick={() => openSheet("alerts")}>Super Alerts</Pill>
          <Pill onClick={() => { setTopKind(kind); openSheet("top"); }}>Top Options</Pill>
        </div>
        <div className="absolute right-0 top-0 bottom-0 w-20 pointer-events-none bg-gradient-to-l from-[#e9e9e9] via-[#e9e9e9]/90 to-transparent dark:from-[#0b0b0b] dark:via-[#0b0b0b]/90" />
        <button aria-label="Scalper settings" onClick={() => setSheet("settings")}
                className="absolute right-3 top-1/2 -translate-y-1/2 h-[34px] w-[34px] rounded-full bg-panel shadow-card grid place-items-center press hover:bg-[#f6f6f6] dark:hover:bg-[#222222]"><EllipsisVertical size={20} strokeWidth={2} /></button>
      </div>

      {error && <div className="mx-3 mb-2 rounded-2xl bg-panel px-4 py-3 text-[14px] text-down" role="alert">{error}</div>}

      {/* charts */}
      <div ref={areaRef} className={`flex-1 min-h-0 flex ${landscape ? "flex-row" : "flex-col"} px-1 pb-1`}
           onPointerMove={onHandleMove} onPointerUp={() => { dragRef.current = false; }} onPointerCancel={() => { dragRef.current = false; }}>
        <div className="min-h-0 min-w-0 flex" style={{ flexBasis: `${prefs.split * 100}%`, flexGrow: 0, flexShrink: 0 }}>
          {prefs.layout === "callput" ? optCard("top", topLeg, "CE", false) : underCard ?? <div className="flex-1 bg-panel rounded-[20px] skeleton" />}
        </div>
        <div className={`shrink-0 grid place-items-center touch-none ${landscape ? "w-[14px] cursor-col-resize" : "h-[14px] cursor-row-resize"}`}
             onPointerDown={(e) => { dragRef.current = true; (e.target as HTMLElement).setPointerCapture?.(e.pointerId); }}>
          <span className={`rounded-full bg-[#222] dark:bg-[#5a5a5a] ${landscape ? "h-9 w-1" : "w-9 h-1"}`} />
        </div>
        <div className="flex-1 min-h-0 min-w-0 flex">
          {prefs.layout === "callput" ? optCard("bottom", bottomLeg, "PE", false) : optCard("bottom", bottomLeg, kind, true)}
        </div>
      </div>

      {/* order from chart: arm, then tap the chart to pick a price */}
      {prefs.layout !== "callput" && (
        <div className="shrink-0 bg-panel px-3 pt-1.5">
          {arm ? (
            <div className="flex items-center justify-between rounded-xl bg-soft px-3.5 py-2 text-[13.5px] animate-fade">
              <span>Tap the chart at your price</span>
              <button className="font-medium underline underline-offset-2" onClick={() => setArm(false)}>Cancel</button>
            </div>
          ) : (
            <button disabled={!tradeLeg} onClick={() => setArm(true)}
                    className="flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-soft text-[13.5px] press disabled:opacity-50">
              <Plus size={16} strokeWidth={2.2} /> Order from chart
            </button>
          )}
        </div>
      )}

      {/* quick trade */}
      <div className="shrink-0 bg-panel px-3 pt-2.5 pb-[calc(10px+env(safe-area-inset-bottom))]">
        {prefs.layout === "callput" ? (
          <div className="grid grid-cols-2 gap-3">
            <button disabled={busy || !topLeg} className="btn h-11 text-[15.5px] text-white bg-buy" onClick={() => place(topLeg, "BUY", lotsTop)}>{busy ? "Placing…" : `Buy Call · ${lotsTop}`}</button>
            <button disabled={busy || !bottomLeg} className="btn h-11 text-[15.5px] text-white bg-buy" onClick={() => place(bottomLeg, "BUY", lotsBottom)}>{busy ? "Placing…" : `Buy Put · ${lotsBottom}`}</button>
          </div>
        ) : (
          <>
            {/* order mode */}
            <div className="mx-auto mb-2.5 flex w-full max-w-[300px] rounded-full bg-soft p-[3px] text-[12.5px]">
              <button onClick={() => setScalpMode("market")} className={`h-[30px] flex-1 rounded-full transition-colors ${scalpMode === "market" ? "bg-ink text-white font-medium" : "text-muted"}`}>1-Tap Market</button>
              <button onClick={() => setScalpMode("limit")} className={`h-[30px] flex-1 rounded-full transition-colors ${scalpMode === "limit" ? "bg-ink text-white font-medium" : "text-muted"}`}>Limit / Trigger</button>
            </div>
            {scalpMode === "limit" && (
              <div className="mb-2.5 flex items-center justify-center gap-2">
                <span className="text-[13px] text-muted">Price</span>
                <input inputMode="decimal" value={limitPx} onChange={(e) => setLimitPx(e.target.value.replace(/[^0-9.]/g, ""))}
                       placeholder={(() => { const v = liveOf(tradeLeg)?.ltp; return v != null ? Number(v).toFixed(2) : "0.00"; })()}
                       className="h-9 w-28 rounded-lg border border-line bg-panel text-center text-[15px] tabular-nums" />
                <span className="text-[12px] text-faint">above LTP = trigger, below = limit</span>
              </div>
            )}
            <div className="flex items-stretch gap-2.5">
              <button disabled={busy || !tradeLeg || (scalpMode === "limit" && !limitPx)}
                      onClick={() => place(tradeLeg, "BUY", lotsBottom, scalpMode === "limit" && limitPx ? { price: Number(limitPx) } : undefined)}
                      className="flex flex-1 flex-col items-center justify-center rounded-xl bg-buy py-1.5 text-white press disabled:opacity-50">
                <span className="text-[15.5px] font-semibold leading-tight">{busy ? "Placing…" : scalpMode === "market" ? "Buy at Mkt" : "Buy"}</span>
                <span className="text-[11px] font-normal opacity-85 leading-tight">{margins.buy != null ? `Margin ${inr(margins.buy).replace(".00", "")}` : "\u00a0"}</span>
              </button>
              <div className="flex w-[104px] shrink-0 flex-col items-center justify-center rounded-xl bg-soft">
                <div className="flex items-center gap-1.5">
                  <button aria-label="Fewer lots" onClick={() => setLotsBottom(Math.max(1, lotsBottom - 1))} className="grid h-7 w-7 place-items-center rounded-full bg-panel press"><Minus size={15} /></button>
                  <span className="w-7 text-center text-[16px] font-semibold tabular-nums">{lotsBottom}</span>
                  <button aria-label="More lots" onClick={() => setLotsBottom(lotsBottom + 1)} className="grid h-7 w-7 place-items-center rounded-full bg-panel press"><Plus size={15} /></button>
                </div>
                <span className="mt-0.5 text-[10.5px] text-muted">{lotsBottom} lot{lotsBottom > 1 ? "s" : ""}{tradeLeg ? ` · ${lotsBottom * tradeLeg.lot_size}` : ""}</span>
              </div>
              <button disabled={busy || !tradeLeg || (scalpMode === "limit" && !limitPx)}
                      onClick={() => place(tradeLeg, "SELL", lotsBottom, scalpMode === "limit" && limitPx ? { price: Number(limitPx) } : undefined)}
                      className="flex flex-1 flex-col items-center justify-center rounded-xl bg-sell py-1.5 text-white press disabled:opacity-50">
                <span className="text-[15.5px] font-semibold leading-tight">{busy ? "Placing…" : scalpMode === "market" ? "Sell at Mkt" : "Sell"}</span>
                <span className="text-[11px] font-normal opacity-85 leading-tight">{margins.sell != null ? `Margin ${inr(margins.sell).replace(".00", "")}` : "\u00a0"}</span>
              </button>
            </div>
          </>
        )}
      </div>

      {orderMenu && (() => {
        const l = orderMenu.leg, p = orderMenu.price;
        const cur = liveOf(l)?.ltp != null ? Number(liveOf(l)!.ltp) : null;
        const buyTag = cur != null && p >= cur ? "TRG" : "LMT";
        const sellTag = cur != null && p <= cur ? "TRG" : "LMT";
        const qty = l ? lotsBottom * l.lot_size : lotsBottom;
        return (
          <Sheet open onClose={() => setOrderMenu(null)} label="Trade from chart">
            <div className="px-3 pt-1 pb-6">
              <button onClick={() => { setOrderMenu(null); place(l, "BUY", lotsBottom, { price: p }); }}
                      className="flex w-full items-center gap-3 px-3 py-3.5 border-b border-line active:bg-soft">
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-buybg text-buy text-[14px] font-bold">B</span>
                <span className="flex-1 text-left text-[16px]">Buy {qty} at {p.toFixed(2)} <span className="text-muted text-[13px]">{buyTag}</span></span>
                <ChevronRight size={18} className="text-faint" />
              </button>
              <button onClick={() => { setOrderMenu(null); place(l, "SELL", lotsBottom, { price: p }); }}
                      className="flex w-full items-center gap-3 px-3 py-3.5 border-b border-line active:bg-soft">
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-sellbg text-sell text-[14px] font-bold">S</span>
                <span className="flex-1 text-left text-[16px]">Sell {qty} at {p.toFixed(2)} <span className="text-muted text-[13px]">{sellTag}</span></span>
                <ChevronRight size={18} className="text-faint" />
              </button>
              <button onClick={() => {
                const c = cur ?? p, key = l.token ? `${l.exchange}:${l.token}` : "";
                saveAlerts([...alerts, { id: uuid(), key, label: legLabel(l), op: p >= c ? "above" : "below", price: p }]);
                setOrderMenu(null); say(`Alert set at ${p.toFixed(2)}`);
              }} className="flex w-full items-center gap-3 px-3 py-3.5 active:bg-soft">
                <AlarmClock size={20} className="shrink-0 text-muted" />
                <span className="flex-1 text-left text-[16px]">Create alert @ {p.toFixed(2)}</span>
                <ChevronRight size={18} className="text-faint" />
              </button>
            </div>
          </Sheet>
        );
      })()}

      {toast && <div role="status" className="fixed left-1/2 -translate-x-1/2 bottom-24 z-[80] max-w-[90vw] rounded-2xl bg-ink text-onink px-4 py-2.5 text-[14px] text-center animate-fade">{toast}</div>}

      {result && (
        <div role="status" aria-live="assertive" onClick={() => setResult(null)}
             className="fixed left-1/2 -translate-x-1/2 bottom-28 z-[90] w-[92vw] max-w-sm cursor-pointer animate-fade">
          <div className={`rounded-2xl px-4 py-3 flex items-center gap-3 shadow-2xl text-white ${result.ok ? "bg-buy" : "bg-sell"}`}>
            <div className="shrink-0 h-10 w-10 rounded-full bg-white/20 grid place-items-center text-[22px] font-bold leading-none">{result.ok ? "✓" : "!"}</div>
            <div className="min-w-0 flex-1">
              <div className="text-[15.5px] font-semibold leading-tight">{result.title}</div>
              <div className="text-[13px] text-white/85 truncate">{result.detail}</div>
            </div>
            <span className="text-[12px] text-white/70 shrink-0">Tap ✕</span>
          </div>
        </div>
      )}

      {/* ------------------------------------------------ sheets */}
      <Sheet open={sheet === "positions"} onClose={() => setSheet(null)} label="Positions">
        <div className="min-h-[86vh] flex flex-col">
          <SheetHead>Positions</SheetHead>
          {positions == null ? <div className="p-4 space-y-3">{[0, 1, 2].map((i) => <div key={i} className="skeleton h-12" />)}</div>
            : positions.length === 0 ? <div className="flex-1 grid place-items-center text-[16px] text-muted">You have no positions</div>
              : positions.map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-3 px-4 py-3.5 border-b border-line">
                  <div className="min-w-0">
                    <div className="text-[15.5px] truncate">{p.symbol}</div>
                    <div className="text-[13px] text-muted">{p.side} {p.quantity} · avg {Number(p.avg_price).toFixed(2)}{p.ltp ? ` · LTP ${Number(p.ltp).toFixed(2)}` : ""}</div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className={`text-[15.5px] tabular-nums ${p.unrealized_pnl != null ? pnlClass(p.unrealized_pnl) : ""}`}>{p.unrealized_pnl != null ? inr(p.unrealized_pnl, true) : "—"}</div>
                    <button className="mt-1 text-[13px] underline underline-offset-2" onClick={async () => {
                      try {
                        await api(`/api/accounts/${accountId}/positions/${p.id}/exit`, { method: "POST", json: { idempotency_key: uuid() } });
                        say(`Exit order sent for ${p.symbol}`); openSheet("positions"); loadPnl();
                      } catch (e) { say((e as Error).message); }
                    }}>Exit</button>
                  </div>
                </div>
              ))}
        </div>
      </Sheet>

      <Sheet open={sheet === "orders"} onClose={() => setSheet(null)} label="Orders">
        <div className="min-h-[86vh] flex flex-col">
          <SheetHead>Orders</SheetHead>
          {orders == null ? <div className="p-4 space-y-3">{[0, 1, 2].map((i) => <div key={i} className="skeleton h-12" />)}</div>
            : orders.length === 0 ? <div className="flex-1 grid place-items-center text-[16px] text-muted">You have no orders</div>
              : orders.map((o) => (
                <div key={o.id} className="flex items-center justify-between gap-3 px-4 py-3.5 border-b border-line">
                  <div className="min-w-0">
                    <div className="text-[15.5px] truncate">{o.symbol}</div>
                    <div className="text-[13px] text-muted">{o.side} {o.quantity} · {o.order_type}{o.exec_price ? ` · ${Number(o.exec_price).toFixed(2)}` : o.limit_price ? ` @ ${Number(o.limit_price).toFixed(2)}` : ""}</div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className={`text-[13.5px] ${o.status === "FILLED" ? "text-up" : o.status === "REJECTED" ? "text-down" : "text-muted"}`}>{o.status}</div>
                    {o.cancellable && <button className="mt-1 text-[13px] underline underline-offset-2" onClick={async () => {
                      try { await api(`/api/accounts/${accountId}/orders/${o.id}/cancel`, { method: "POST" }); openSheet("orders"); } catch (e) { say((e as Error).message); }
                    }}>Cancel</button>}
                  </div>
                </div>
              ))}
        </div>
      </Sheet>

      <Sheet open={sheet === "funds"} onClose={() => setSheet(null)} label="Available balance">
        <div className="px-4 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <div className="pt-3 pb-4 text-[19px]">Available balance</div>
          <div className="rounded-[18px] border border-line px-4">
            {[["For Stocks delivery"], ["For Stocks intraday, Futures & Options"]].map(([label], i) => (
              <button key={i} onClick={() => nav("/funds")} className={`w-full flex items-center justify-between gap-3 py-4 text-left ${i ? "" : "border-b border-line"}`}>
                <span className="text-[16px] leading-snug">{label}</span>
                <span className="flex items-center gap-2 shrink-0 text-[17px] font-medium tabular-nums">{acct ? inr(acct.balance) : "—"}<ChevronRight size={18} strokeWidth={1.6} className="text-muted" /></span>
              </button>
            ))}
          </div>
          <button className="btn w-full h-12 mt-8 text-[16px] bg-ink text-onink" onClick={() => nav("/funds")}>Add funds</button>
        </div>
      </Sheet>

      <Sheet open={sheet === "alerts"} onClose={() => setSheet(null)} label="Super alerts">
        <div className="min-h-[86vh] flex flex-col">
          <div className="px-4 pt-3 pb-3 text-[19px]">Create Super Alert on</div>
          {[
            fno && { key: quote?.token ? `${fno.is_index ? "NSE" : quote.exchange}:${quote.token}` : "", label: underlyingName, ltp: liveQuote?.ltp != null ? Number(liveQuote.ltp) : null },
            ...[topLeg, bottomLeg].filter(Boolean).map((l) => ({ key: l!.token ? `${l!.exchange}:${l!.token}` : "", label: `${legLabel(l)} ${l === legOf("PE") ? "Put" : "Call"}`, ltp: liveOf(l)?.ltp != null ? Number(liveOf(l)!.ltp) : null })),
          ].filter((x): x is { key: string; label: string; ltp: number | null } => !!x).map((x) => (
            <button key={x.label} disabled={!x.key} onClick={() => { setAlertOn(x); setAlertOp("above"); setAlertPrice(x.ltp != null ? x.ltp.toFixed(2) : ""); setSheet("alertForm"); }}
                    className="w-full flex items-center justify-between px-4 py-4 border-b border-line text-left text-[16px] active:bg-soft disabled:text-faint">
              {x.label}<ChevronRight size={20} strokeWidth={1.6} className="text-muted" />
            </button>
          ))}
          {alerts.length > 0 && (
            <div className="px-4 pt-5">
              <div className="text-[14px] text-muted pb-2">Active alerts</div>
              {alerts.map((a) => (
                <div key={a.id} className="flex items-center justify-between py-2.5 border-b border-line text-[14.5px]">
                  <span className="min-w-0 truncate">{a.label} {a.op} {a.price.toFixed(2)}</span>
                  <button aria-label="Delete alert" className="h-8 w-8 grid place-items-center text-muted" onClick={() => saveAlerts(alerts.filter((x) => x.id !== a.id))}><Trash2 size={17} /></button>
                </div>
              ))}
            </div>
          )}
          <div className="flex-1" />
          <div className="m-4 rounded-[12px] border border-line bg-[#efefef] dark:bg-[#2a2a2a] px-4 py-3 text-[15px] text-[#444] dark:text-[#bdbdbd] leading-snug">
            • Alerts are checked against live prices while SAHI is open, and fire once.
          </div>
        </div>
      </Sheet>

      <Sheet open={sheet === "alertForm"} onClose={() => setSheet("alerts")} label="New super alert">
        {alertOn && (
          <div className="px-4 pb-[calc(16px+env(safe-area-inset-bottom))]">
            <div className="pt-3 text-[19px]">{alertOn.label}</div>
            <div className="text-[14px] text-muted mt-0.5">LTP {alertOn.ltp != null ? alertOn.ltp.toFixed(2) : "—"}</div>
            <div className="mt-5"><Segmented items={[["above", "Price goes above"], ["below", "Price goes below"]]} value={alertOp} onChange={setAlertOp} /></div>
            <input className="input mt-4 text-[17px]" type="number" inputMode="decimal" step="0.05" value={alertPrice} onChange={(e) => setAlertPrice(e.target.value)} aria-label="Alert price" />
            <button className="btn w-full h-12 mt-5 text-[16px] bg-ink text-onink" disabled={!(Number(alertPrice) > 0)} onClick={() => {
              saveAlerts([...alerts, { id: uuid(), key: alertOn.key, label: alertOn.label, op: alertOp, price: Number(alertPrice) }]);
              say(`Alert set: ${alertOn.label} ${alertOp} ${Number(alertPrice).toFixed(2)}`); setSheet("alerts");
            }}>Create alert</button>
          </div>
        )}
      </Sheet>

      <Sheet open={sheet === "top"} onClose={() => setSheet(null)} label="Top options">
        <div className="min-h-[86vh]">
          <SheetHead>Top Options</SheetHead>
          <div className="flex justify-end px-4 py-4 border-b border-line">
            <Segmented size="sm" tone="light" items={[["CE", "Call"], ["PE", "Put"]]} value={topKind} onChange={setTopKind} />
          </div>
          {!chain && <div className="p-4 space-y-3">{[0, 1, 2].map((i) => <div key={i} className="skeleton h-12" />)}</div>}
          <div className="px-4">
            {topRows.map(([tag, x], i) => {
              const lv = liveTop.find((l) => l.symbol === x.leg.symbol) ?? x.leg;
              return (
                <button key={tag} onClick={() => { setStrike(x.strike); setKind(topKind); if (prefs.layout === "callput") setP({ layout: "index" }); setSheet(null); }}
                        className={`w-full flex items-start justify-between gap-3 py-4 text-left active:bg-soft ${i < topRows.length - 1 ? "border-b border-line" : ""}`}>
                  <div>
                    <div className="text-[16.5px]">{symbol} {expiryText(expiry)} {strikeText(x.strike)} {topKind === "CE" ? "Call" : "Put"}</div>
                    <span className="inline-block mt-1.5 px-2 py-[1px] rounded-full bg-[#ececec] dark:bg-[#2a2a2a] text-[12.5px] text-[#444] dark:text-[#bdbdbd]">{tag}</span>
                  </div>
                  <div className="text-right">
                    <div className="text-[16.5px] font-medium tabular-nums">{lv.ltp != null ? Number(lv.ltp).toFixed(2) : "—"}</div>
                    <div className={`text-[15px] tabular-nums ${lv.change != null ? pnlClass(lv.change) : ""}`}>{changeLine(lv.change != null ? Number(lv.change) : null, lv.pct != null ? Number(lv.pct) : null)}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </Sheet>

      <Sheet open={sheet === "settings"} onClose={() => setSheet(null)} label="Scalper settings">
        <div className="px-4 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <div className="pt-3 pb-3 px-2 text-[17px] text-[#444] dark:text-[#bdbdbd]">Scalper Settings</div>
          <div className="rounded-[18px] border border-line divide-y divide-line overflow-hidden">
            <SettingRow icon={<SlidersHorizontal size={24} strokeWidth={1.7} />} title="Order defaults" sub="Set auto SL/TP, default order types and quantity" onClick={() => setSheet("defaults")} />
            <SettingRow icon={<Rows2 size={24} strokeWidth={1.7} />} title="Layout selection" sub="Index + Call/Put, Call + Put" onClick={() => setSheet("layout")} />
            <SettingRow icon={<Link2 size={24} strokeWidth={1.7} />} title="Sync across charts" sub="Crosshair and Time interval sync" onClick={() => setSheet("sync")} />
          </div>
          <div className="pt-6 pb-3 px-2 text-[17px] text-[#444] dark:text-[#bdbdbd]">Learn</div>
          <div className="rounded-[18px] border border-line divide-y divide-line overflow-hidden">
            <SettingRow icon={<Presentation size={24} strokeWidth={1.7} />} title="Practice mode" sub="Every trade here uses virtual money" onClick={() => say("SAHI Paper Trading: every trade is already practice with virtual money")} />
            <SettingRow icon={<CircleHelp size={24} strokeWidth={1.7} />} title="Guided tour" sub="Step by step guide to use Scalper" onClick={() => say("Guided tour is coming soon")} />
            <SettingRow icon={<CirclePlay size={24} strokeWidth={1.7} />} title="Video Tutorials" sub="Quick videos to master options scalper" onClick={() => say("Video tutorials are coming soon")} />
          </div>
        </div>
      </Sheet>

      <Sheet open={sheet === "defaults"} onClose={() => setSheet("settings")} label="Order defaults">
        <div className="px-4 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <div className="pt-3 pb-2 text-[19px]">Order defaults</div>
          <div className="flex items-center justify-between py-4 border-b border-line">
            <span className="text-[16px]">Default quantity</span>
            <div className="flex items-center gap-2">
              <button aria-label="Fewer lots" className="icon-btn-grey" onClick={() => { const n = Math.max(1, prefs.lots - 1); setP({ lots: n }); setLotsTop(n); setLotsBottom(n); }}><Minus size={16} /></button>
              <span className="w-16 text-center text-[15px] tabular-nums">{prefs.lots} lot{prefs.lots > 1 ? "s" : ""}</span>
              <button aria-label="More lots" className="icon-btn-grey" onClick={() => { const n = prefs.lots + 1; setP({ lots: n }); setLotsTop(n); setLotsBottom(n); }}><Plus size={16} /></button>
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 py-4 border-b border-line">
            <span className="text-[16px]">Product</span>
            <Segmented size="sm" tone="light" items={[["INTRADAY", "Intraday"], ["NRML", "Carry forward"]]} value={prefs.product} onChange={(v) => setP({ product: v })} />
          </div>
          <div className="flex items-center justify-between py-4 border-b border-line"><span className="text-[16px]">Order type</span><span className="text-[15px] text-muted">Market</span></div>
          {([["slPts", "Auto stop loss", "points below a buy (above a sell)"], ["tpPts", "Auto target", "points above a buy (below a sell)"]] as const).map(([k, label, sub]) => (
            <label key={k} className="flex items-center justify-between gap-3 py-4 border-b border-line last:border-0">
              <span><span className="block text-[16px]">{label}</span><span className="block text-[13px] text-muted">{sub} · empty = off</span></span>
              <input className="input !w-[110px] text-right" type="number" inputMode="decimal" min="0" step="0.05" placeholder="Off" value={prefs[k]} onChange={(e) => setP({ [k]: e.target.value } as Partial<Prefs>)} />
            </label>
          ))}
        </div>
      </Sheet>

      <Sheet open={sheet === "layout"} onClose={() => setSheet("settings")} label="Layout selection">
        <div className="px-4 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <div className="pt-3 pb-3 text-[19px]">Layout selection</div>
          {([["index", "Index + Call/Put", "The underlying above, one option below (switch Call / Put on the card)"], ["callput", "Call + Put", "The call above and the put below, same strike"]] as const).map(([v, t, sub]) => (
            <button key={v} onClick={() => { setP({ layout: v }); setSheet(null); }}
                    className={`w-full text-left rounded-[16px] px-4 py-3.5 mb-3 border ${prefs.layout === v ? "border-ink border-[1.5px]" : "border-line"}`}>
              <div className="text-[16.5px]">{t}</div><div className="text-[13.5px] text-muted mt-0.5">{sub}</div>
            </button>
          ))}
        </div>
      </Sheet>

      <Sheet open={sheet === "sync"} onClose={() => setSheet(null)} label="Sync across charts">
        <div className="px-4 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <div className="pt-3 pb-2 text-[19px]">Sync across charts</div>
          <div className="flex items-center justify-between gap-4 py-4 border-b border-line">
            <div><div className="text-[16px]">Crosshair sync</div><div className="text-[13px] text-muted">Pointing at a time on one chart shows it on the other</div></div>
            <Switch on={prefs.syncCross} onChange={(v) => { setP({ syncCross: v }); setCross(null); }} label="Crosshair sync" />
          </div>
          <div className="flex items-center justify-between gap-4 py-4">
            <div><div className="text-[16px]">Time interval sync</div><div className="text-[13px] text-muted">Both charts use the same interval</div></div>
            <Switch on={prefs.syncTf} onChange={(v) => setP(v ? { syncTf: true, tfBottom: prefs.tfTop } : { syncTf: false })} label="Time interval sync" />
          </div>
        </div>
      </Sheet>

      <Sheet open={sheet === "picker"} onClose={() => setSheet(null)} label="Choose contract">
        <div className="pb-[calc(16px+env(safe-area-inset-bottom))]">
          <div className="px-4 pt-3 pb-3 text-[19px]">Choose strike</div>
          <div className="flex gap-2 overflow-x-auto no-scrollbar px-4 pb-3">
            {(fno?.option_expiries ?? []).slice(0, 8).map((e) => (
              <button key={e} onClick={() => setExpiry(e)} className={e === expiry ? "chip-on" : "chip"}>{expiryText(e)}</button>
            ))}
          </div>
          <div className="max-h-[60vh] overflow-y-auto">
            {chain?.rows.map((r) => (
              <button key={r.strike} onClick={() => { setStrike(r.strike); setSheet(null); }}
                      className={`w-full grid grid-cols-3 items-center px-4 py-3 border-b border-line text-[15.5px] tabular-nums ${r.strike === strike ? "bg-[#f1f1f1] dark:bg-[#222222]" : "active:bg-soft"}`}>
                <span className="text-left">{r.ce?.ltp != null ? Number(r.ce.ltp).toFixed(2) : "—"}<span className="text-[12px] text-muted"> C</span></span>
                <span className="text-center font-medium">{strikeText(r.strike)}{r.strike === chain.atm_strike && <span className="text-[11px] text-muted"> ATM</span>}</span>
                <span className="text-right">{r.pe?.ltp != null ? Number(r.pe.ltp).toFixed(2) : "—"}<span className="text-[12px] text-muted"> P</span></span>
              </button>
            ))}
          </div>
        </div>
      </Sheet>
    </div>
  );
}
