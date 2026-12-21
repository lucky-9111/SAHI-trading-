import { CalendarClock, ChevronsUpDown, Hourglass, Info, Minus, Plus, ShieldAlert, SlidersHorizontal, Target, Wallet, Zap } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "../contexts/AuthContext";
import { api } from "../services/api";
import { inr, pnlClass } from "../utils/format";
import { useLiveTick } from "../utils/liveSocket";
import { sessionHint, type MarketSession } from "../utils/marketStatus";
import { displayName } from "../utils/names";
import { uuid } from "../utils/uuid";
import { MarketClosedDialog } from "./MarketStatus";
import { Segmented, Switch } from "./ui";

interface Preview {
  ltp: string | null; market_open: boolean | null; entry_price: string | null; suggested_quantity: number | null;
  quantity: number; max_risk_amount: string; balance: string; errors: string[]; warnings: string[];
  order_value?: string; required_funds?: string; entry_charges?: string; risk_per_share?: string; total_risk?: string;
  reward_per_share?: string; potential_reward?: string; risk_reward?: string; estimated_net_reward?: string;
  market?: MarketSession; after_hours_mode?: "QUEUE" | "REJECT"; market_closed_block?: string | null;
  auto?: { order_type: "LIMIT" | "SL-M"; waits_for: "RISE" | "FALL" | "NOW" } | null;
}
interface OrderResult {
  id: number; status: string; exec_price: string | null; reject_reason: string | null; side: string; quantity: number;
  filled_quantity: number; order_type: string; limit_price: string | null; trigger_price: string | null;
}
interface Strategy { id: number; name: string }
type OrderType = "AUTO" | "MARKET" | "LIMIT" | "SL" | "SL-M";
type Side = "BUY" | "SELL";

const PRODUCTS: Record<string, [string, string][]> = {
  EQ: [["DELIVERY", "Delivery"], ["INTRADAY", "Intraday"], ["SWING", "Swing"]],
  FUT: [["INTRADAY", "Intraday"], ["NRML", "Carry forward"]],
  OPT: [["INTRADAY", "Intraday"], ["NRML", "Carry forward"]],
};

function Line({ label, value, cls = "" }: { label: string; value: ReactNode; cls?: string }) {
  return <div className="flex justify-between text-[13px] lg:text-[14px] py-1"><span className="text-muted">{label}</span><span className={cls}>{value}</span></div>;
}

function PlanRow({ icon: I, tone = "", children }: { icon: typeof Info; tone?: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-1.5">
      <I size={18} strokeWidth={1.8} className={`mt-[2px] shrink-0 ${tone}`} />
      <div className="text-[13.5px] lg:text-[14px] leading-5">{children}</div>
    </div>
  );
}

function LevelCard({ badge, badgeCls, title, hint, on, onToggle, children, locked = false }: {
  badge: string; badgeCls: string; title: string; hint: string; on: boolean; onToggle: (v: boolean) => void; children: ReactNode; locked?: boolean;
}) {
  return (
    <div className="rounded-[20px] lg:rounded-2xl border border-line px-4 py-3.5 lg:px-3 lg:py-2 transition-all">
      <div className="flex items-center gap-4 lg:gap-3">
        <span className={`h-10 w-10 lg:h-8 lg:w-8 grid place-items-center rounded-xl lg:rounded-lg text-[15px] lg:text-[13px] font-medium ${badgeCls}`}>{badge}</span>
        <span className="text-[16px] lg:text-[15px]">{title}</span>
        <span title={hint} className="text-ink"><Info size={19} strokeWidth={1.7} /></span>
        <div className="flex-1" />
        {locked ? <span className="text-[12.5px] lg:text-[13px] text-muted">Required</span> : <Switch on={on} onChange={onToggle} label={title} />}
      </div>
      {on && <div className="mt-4 lg:mt-2.5 animate-fade">{children}</div>}
    </div>
  );
}

export default function OrderPanel({ symbol, exchange, lotSize = 1, itype = "EQ", pct, onDone, onPlaced, initialSide = "BUY", sheet = false, token, initialType, initialPrice }: {
  symbol: string; exchange: string; lotSize?: number; itype?: "EQ" | "FUT" | "OPT"; pct?: string | null; onDone?: () => void;
  /** called once the backend accepted the order (not rejected), with the result text: a sheet closes itself here */
  onPlaced?: (text: string) => void;
  initialSide?: Side; sheet?: boolean; token?: string;
  /** opened from the chart's (+): a LIMIT (limit price) or SL-M (trigger price) at the tapped price */
  initialType?: "LIMIT" | "SL-M"; initialPrice?: number;
}) {
  const { accountId, refreshAccounts } = useAuth();
  const [side, setSide] = useState<Side>(initialSide);
  const [orderType, setOrderType] = useState<OrderType>(initialType ?? "MARKET");
  const [product, setProduct] = useState<string>(itype === "EQ" ? "DELIVERY" : "INTRADAY");
  const [validity, setValidity] = useState<"DAY" | "GTT">("DAY");
  const [qty, setQty] = useState("1");
  const [price, setPrice] = useState(initialType === "LIMIT" && initialPrice ? initialPrice.toFixed(2) : "");
  const [trigger, setTrigger] = useState(initialType === "SL-M" && initialPrice ? initialPrice.toFixed(2) : "");
  const [slOn, setSlOn] = useState(false);
  const [tpOn, setTpOn] = useState(false);
  const [sl, setSl] = useState("");
  const [target, setTarget] = useState("");
  const [strategyId, setStrategyId] = useState("");
  const [strategies, setStrategies] = useState<Strategy[]>([]);
  const [details, setDetails] = useState(false);
  const [pv, setPv] = useState<Preview | null>(null);
  const [pvError, setPvError] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [closedMsg, setClosedMsg] = useState<string | null>(null);
  const key = useRef(uuid());
  const lots = lotSize > 1;
  const buy = side === "BUY";
  const isAuto = orderType === "AUTO";      // "enter when the price touches my entry"; the server picks LIMIT or SL-M from the price
  const needsLimit = orderType === "LIMIT" || orderType === "SL";
  const needsTrigger = orderType === "SL" || orderType === "SL-M";
  const { tick, fresh } = useLiveTick(token ? exchange : undefined, token);
  const ltp = fresh && tick ? String(tick.ltp) : pv?.ltp ?? null;

  useEffect(() => { setSide(initialSide); }, [initialSide]);
  useEffect(() => {
    api<Strategy[]>("/api/strategies").then((list) => {
      setStrategies(list);
      let last = "";
      try { last = localStorage.getItem("agt_strategy") ?? ""; } catch { /* storage unavailable */ }
      const pick = list.find((s) => String(s.id) === last) ?? list.find((s) => s.name === "Manual") ?? list[0];
      if (pick) setStrategyId(String(pick.id));
    }).catch(() => {});
  }, []);
  useEffect(() => {
    if (!strategyId) return;
    try { localStorage.setItem("agt_strategy", strategyId); } catch { /* ignore */ }
  }, [strategyId]);

  const intraday = product === "INTRADAY";
  useEffect(() => { if (intraday) setValidity("DAY"); }, [intraday]);
  useEffect(() => {
    if (orderType === "LIMIT" && !price && ltp) setPrice(String(Number(ltp)));
  }, [orderType, ltp, price]);

  const body = () => ({
    symbol, exchange, side, order_type: orderType, product, validity,
    quantity: Number(qty) > 0 ? Number(qty) * lotSize : undefined,
    limit_price: (needsLimit || isAuto) && price ? price : undefined,
    trigger_price: needsTrigger && trigger ? trigger : undefined,
    stop_loss: slOn && sl ? sl : undefined, target: tpOn && target ? target : undefined,
    strategy_id: strategyId ? Number(strategyId) : undefined,
  });

  useEffect(() => {
    if (!accountId) return;
    const t = setTimeout(() => {
      api<Preview>(`/api/accounts/${accountId}/orders/preview`, { method: "POST", json: body() })
        .then((p) => { setPv(p); setPvError(""); })
        .catch((e) => setPvError(e.message));
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, symbol, side, orderType, product, validity, qty, price, trigger, slOn, sl, tpOn, target, lotSize]);

  const place = async () => {
    if (!accountId) return;
    setResult(null);
    if (pv?.market_closed_block) { setClosedMsg(pv.market_closed_block); return; }   // closed: no order is sent at all
    setBusy(true);
    try {
      const r = await api<OrderResult>(`/api/accounts/${accountId}/orders`, { method: "POST", json: { ...body(), idempotency_key: key.current } });
      key.current = uuid();
      // the backend decides the outcome; the panel only reports the status it returned
      const texts: Record<string, string> = {
        FILLED: `${r.side} ${r.quantity} ${symbol} executed at ${inr(r.exec_price)}`,
        PARTIALLY_FILLED: `${r.filled_quantity} of ${r.quantity} executed at ${inr(r.exec_price)}. The rest is still working.`,
        PENDING: `Order #${r.id} is pending. It executes only at a fresh live price once the market is open.`,
        OPEN: `Limit order #${r.id} is open at ${inr(r.limit_price)}.`,
        TRIGGER_PENDING: `Stop-loss order #${r.id} waits for its trigger at ${inr(r.trigger_price)}.`,
      };
      if (isAuto) {
        const at = inr(r.limit_price ?? r.trigger_price);
        const move = r.order_type === "SL-M" ? (buy ? "rises" : "falls") : (buy ? "falls" : "rises");
        const what = `${buy ? "buy" : "sell"} ${r.quantity} ${displayName(symbol)} when the price ${move} to ${at}. Stop loss ${inr(sl)} is attached`;
        texts.OPEN = texts.TRIGGER_PENDING = `Auto order #${r.id} is set: it will ${what}.`;
        texts.PENDING = `Auto order #${r.id} is saved: from the market open it will ${what}.`;
      }
      if (r.status === "REJECTED" && r.reject_reason?.startsWith("Market closed")) setClosedMsg(r.reject_reason);  // the backend has the last word
      else if (r.status === "REJECTED") setResult({ ok: false, text: `Order rejected: ${r.reject_reason}` });
      const accepted = r.status !== "REJECTED";
      const text = texts[r.status] ?? `Order #${r.id}: ${r.status}`;
      if (accepted) setResult({ ok: true, text });
      await refreshAccounts();
      onDone?.();
      if (accepted) onPlaced?.(text);       // a rejection stays on screen so it can be fixed
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const pickType = (t: OrderType) => {
    setOrderType(t);
    if (t !== "LIMIT" && t !== "AUTO") setPrice("");
    setTrigger("");
    if (t === "AUTO") { setSlOn(true); if (!intraday) setValidity("GTT"); }   // an auto order always carries a stop loss
  };
  const step = (d: number) => setQty(String(Math.max(1, (Number(qty) || 0) + d)));
  const blocked = !!pv && pv.errors.length > 0;
  const autoReady = !isAuto || (Number(price) > 0 && slOn && Number(sl) > 0);
  const canPlace = !!accountId && !busy && Number(qty) > 0 && !blocked && autoReady && (!needsLimit || Number(price) > 0) && (!needsTrigger || Number(trigger) > 0);
  // the live price decides how an auto entry waits (same rule as the server: above the price -> rise to it, below -> fall to it)
  const waits = isAuto && Number(price) > 0 && ltp ? (Number(price) > Number(ltp) ? "RISE" : Number(price) < Number(ltp) ? "FALL" : "NOW") : pv?.auto?.waits_for ?? null;
  const units = lots ? `${qty} lot${Number(qty) === 1 ? "" : "s"}` : `${qty} ${itype === "EQ" ? (Number(qty) === 1 ? "share" : "shares") : "qty"}`;
  const name = displayName(symbol);
  const cash = pv?.required_funds && pv.entry_charges ? Number(pv.required_funds) - Number(pv.entry_charges) : null;
  const label = "text-[16px] lg:text-[14.5px] text-[#555] dark:text-[#a3a3a3]";
  const seg = sheet ? "md" : "sm";

  return (
    <div className={sheet ? "" : "card overflow-hidden lg:flex lg:flex-col lg:max-h-[calc(100vh-112px)]"}>
      <div className="px-5 pt-4 pb-6 space-y-6 lg:px-4 lg:pt-3 lg:pb-4 lg:space-y-3.5 lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[19px] lg:text-[18px] truncate">{displayName(symbol)}</div>
            <div className="text-[16px] lg:text-[15px] mt-0.5 flex items-baseline gap-2">
              <span className="font-medium">{ltp ? Number(ltp).toFixed(2) : <span className="text-muted text-[14px] lg:text-[15px]">No price</span>}</span>
              {pct && <span className={pnlClass(pct)}>({Number(pct) > 0 ? "+" : ""}{Number(pct).toFixed(2)}%)</span>}
              <span className="text-muted text-[15px] lg:text-[16px]">{exchange}</span>
            </div>
          </div>
          <button type="button" onClick={() => setSide(buy ? "SELL" : "BUY")} aria-label={`Switch to ${buy ? "sell" : "buy"}`}
                  className={`inline-flex items-center gap-1.5 rounded-full px-4 py-2 lg:px-3 lg:py-1.5 text-[16px] lg:text-[14.5px] press transition-colors ${buy ? "bg-buybg text-buy" : "bg-sellbg text-sell"}`}>
            {buy ? "Buy" : "Sell"}<ChevronsUpDown size={17} />
          </button>
        </div>

        <div className="flex items-center justify-between gap-2">
          <Segmented size={seg} label="Product" items={PRODUCTS[itype] as [string, string][]} value={product} onChange={setProduct} />
          <button type="button" aria-label="Order details" aria-pressed={details} onClick={() => setDetails(!details)} title="Risk, reward and charges"
                  className={`h-12 w-12 lg:h-10 lg:w-10 shrink-0 grid place-items-center rounded-full border transition-colors ${details ? "border-ink bg-soft" : "border-line hover:border-[#cfcfcf] dark:hover:border-[#4a4a4a]"}`}>
            <SlidersHorizontal size={19} strokeWidth={1.7} />
          </button>
        </div>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className={label}>{lots ? "Lots" : "Quantity"}</div>
            {lots && <div className="text-[12px] lg:text-[13px] text-muted">1 lot = {lotSize} qty{Number(qty) > 0 ? ` · total ${Number(qty) * lotSize}` : ""}</div>}
          </div>
          <div className="flex items-center rounded-full bg-panel2 px-1.5 py-1.5 lg:py-1">
            <button type="button" aria-label="Decrease quantity" className="h-11 w-11 lg:h-9 lg:w-9 grid place-items-center rounded-full select-none transition-colors hover:bg-panel/70 active:bg-panel text-[#555] dark:text-[#a3a3a3]" onClick={() => step(-1)}><Minus size={22} strokeWidth={1.6} /></button>
            <input aria-label="Quantity" className="w-16 bg-transparent text-center text-[16.5px] lg:text-[16px] outline-none" type="number" min="1" step="1" inputMode="numeric"
                   value={qty} onChange={(e) => setQty(e.target.value)} />
            <button type="button" aria-label="Increase quantity" className="h-11 w-11 lg:h-9 lg:w-9 grid place-items-center rounded-full select-none transition-colors hover:bg-panel/70 active:bg-panel text-[#555] dark:text-[#a3a3a3]" onClick={() => step(1)}><Plus size={22} strokeWidth={1.6} /></button>
          </div>
        </div>
        {pv?.suggested_quantity ? (
          <button type="button" className="-mt-5 lg:-mt-2 text-[12px] lg:text-[13px] text-muted underline underline-offset-2" title={`Risk ${inr(pv.max_risk_amount)} per trade`}
                  onClick={() => setQty(String(pv.suggested_quantity! / lotSize))}>
            Size by risk: {pv.suggested_quantity / lotSize}{lots ? " lot(s)" : ""}
          </button>
        ) : null}

        <div className="flex items-center justify-between gap-3">
          <div className={label}>Trade</div>
          <Segmented size={seg} tone="light" label="Trade mode" value={isAuto ? "AUTO" : "REGULAR"}
                     items={[["REGULAR", "Regular"], ["AUTO", <><Zap size={14} strokeWidth={2} />Auto trade</>]]}
                     onChange={(m) => pickType(m === "AUTO" ? "AUTO" : "MARKET")} />
        </div>

        {!isAuto && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className={label}>Order type</div>
            <Segmented size={seg} tone="light" label="Order type" items={[["MARKET", "Market"], ["LIMIT", "Limit"], ["SL", "SL"], ["SL-M", "SL-M"]]} value={orderType}
                       onChange={pickType} />
          </div>
        )}

        {isAuto && (
          <div className="animate-fade space-y-2 lg:space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <div className={label}>Entry price</div>
              <input aria-label="Entry price" className="input !w-[190px] lg:!w-[150px] !rounded-2xl lg:!py-2 text-right text-[17px] lg:text-[16px]" type="number" step="0.05" inputMode="decimal"
                     placeholder={ltp ? Number(ltp).toFixed(2) : "₹"} value={price} onChange={(e) => setPrice(e.target.value)} />
            </div>
            <div className="text-[12.5px] lg:text-[13px] text-muted">
              {waits === "RISE" ? `${buy ? "Buys" : "Sells"} when the price rises to ${inr(price)}${ltp ? ` (now ${inr(ltp)})` : ""}, at the market price once it is touched.`
                : waits === "FALL" ? `${buy ? "Buys" : "Sells"} when the price falls to ${inr(price)}${ltp ? ` (now ${inr(ltp)})` : ""}, never ${buy ? "above" : "below"} ${inr(price)}.`
                : waits === "NOW" ? `The price is at your entry now: it ${buy ? "buys" : "sells"} straight away.`
                : `${buy ? "Buys" : "Sells"} automatically when the price touches your entry price, whether it has to rise or fall to it.`}
            </div>
          </div>
        )}

        {needsTrigger && (
          <div className="flex items-center justify-between gap-3 animate-fade">
            <div className={label}>Price <b className="font-medium text-ink">Trigger</b></div>
            <input aria-label="Trigger price" className="input !w-[190px] lg:!w-[150px] !rounded-2xl lg:!py-2 text-right text-[17px] lg:text-[16px]" type="number" step="0.05" inputMode="decimal"
                   value={trigger} onChange={(e) => setTrigger(e.target.value)} />
          </div>
        )}
        {needsLimit && (
          <div className="flex items-center justify-between gap-3 animate-fade">
            <div className={label}>Price <b className="font-medium text-ink">Limit</b></div>
            <input aria-label="Limit price" className="input !w-[190px] lg:!w-[150px] !rounded-2xl lg:!py-2 text-right text-[17px] lg:text-[16px]" type="number" step="0.05" inputMode="decimal"
                   value={price} onChange={(e) => setPrice(e.target.value)} />
          </div>
        )}
        {needsTrigger && (
          <div className="-mt-3 text-[12.5px] lg:text-[13px] text-muted">
            {orderType === "SL" ? "When the price reaches the trigger, a limit order at your limit price is sent." : "When the price reaches the trigger, a market order is sent."}
          </div>
        )}

        {!intraday && (
          <div className="flex items-center justify-between gap-3">
            <div className={label}>Validity</div>
            <Segmented size={seg} tone="light" label="Validity" items={[["DAY", "Day"], ["GTT", "GTT"]]} value={validity} onChange={setValidity} />
          </div>
        )}
        {isAuto && !intraday && (
          <div className="-mt-3 lg:-mt-1.5 text-[12.5px] lg:text-[13px] text-muted">
            {validity === "GTT" ? "GTT: keeps watching every trading day until your entry price comes or you cancel." : "Day: if the entry price does not come today, the order expires at the close."}
          </div>
        )}

        <LevelCard badge="SL" badgeCls="bg-sellbg text-sell" title="Stop Loss" on={slOn || isAuto} locked={isAuto}
                   hint="Closes the position automatically if the price moves against you to this level."
                   onToggle={(v) => { setSlOn(v); if (!v) setSl(""); }}>
          <input aria-label="Stop loss price" className="input lg:!py-2 text-right text-[16px] lg:text-[15px]" type="number" step="0.05" inputMode="decimal" placeholder="Stop loss price ₹" value={sl} onChange={(e) => setSl(e.target.value)} />
        </LevelCard>
        <LevelCard badge="TP" badgeCls="bg-buybg text-buy" title="Take Profit" on={tpOn}
                   hint="Closes the position automatically when the price reaches this target."
                   onToggle={(v) => { setTpOn(v); if (!v) setTarget(""); }}>
          <input aria-label="Target price" className="input lg:!py-2 text-right text-[16px] lg:text-[15px]" type="number" step="0.05" inputMode="decimal" placeholder="Target price ₹" value={target} onChange={(e) => setTarget(e.target.value)} />
        </LevelCard>

        <label className="flex items-center justify-between gap-3"><span className={label}>Strategy</span>
          <select className="h-12 lg:h-10 rounded-full border border-line bg-panel px-4 text-[15px] lg:text-[14.5px] min-w-[170px] lg:min-w-[150px] transition-colors hover:border-[#cfcfcf] dark:hover:border-[#4a4a4a]" value={strategyId} onChange={(e) => setStrategyId(e.target.value)} aria-label="Strategy">
            {strategies.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>

        {isAuto && (
          <div className="rounded-[20px] border border-line p-4 lg:p-3 animate-fade" aria-label="Auto trade plan">
            <div className="text-[15px] lg:text-[14.5px] font-medium mb-1">Your plan</div>
            {Number(price) > 0 && Number(qty) > 0 && slOn && Number(sl) > 0 ? (
              <>
                <PlanRow icon={Hourglass} tone="text-muted">
                  Waits until {name} {waits === "NOW" ? "is" : waits === "FALL" ? "falls to" : waits === "RISE" ? "rises to" : "touches"} <b className="font-medium">{inr(price)}</b>
                  {ltp ? <span className="text-muted"> · now {inr(ltp)}</span> : null}
                </PlanRow>
                <PlanRow icon={Wallet} tone={buy ? "text-buy" : "text-sell"}>
                  Then {buy ? "buys" : "sells"} {units}{pv?.required_funds ? <> · about <b className="font-medium">{inr(pv.required_funds)}</b> {itype === "EQ" && product !== "INTRADAY" ? "debited" : "blocked"} from your account, charges included</> : null}
                </PlanRow>
                <PlanRow icon={ShieldAlert} tone="text-sell">
                  If it {buy ? "falls" : "rises"} to <b className="font-medium">{inr(sl)}</b>, {buy ? "sells" : "buys back"} everything by itself
                  {pv?.total_risk ? <> · max loss about <b className="font-medium text-down">{inr(pv.total_risk)}</b> + charges</> : null}
                </PlanRow>
                {tpOn && Number(target) > 0 && (
                  <PlanRow icon={Target} tone="text-buy">
                    If it {buy ? "rises" : "falls"} to <b className="font-medium">{inr(target)}</b>, {buy ? "sells" : "buys back"} everything by itself
                    {pv?.potential_reward ? <> · profit about <b className="font-medium text-up">{inr(pv.potential_reward)}</b>{pv.risk_reward ? ` (1 : ${pv.risk_reward})` : ""}</> : null}
                  </PlanRow>
                )}
                <PlanRow icon={CalendarClock} tone="text-muted">
                  {intraday ? "Intraday: if it is still open near the close, it is squared off automatically."
                    : validity === "GTT" ? "Keeps watching every trading day until it executes or you cancel it in the Order book."
                    : "Today only: if the entry price does not come before the close, the order expires."}
                  {" "}The money comes back to your account when the position closes. You don't need to keep the app open.
                </PlanRow>
              </>
            ) : (
              <div className="text-[13px] lg:text-[13.5px] text-muted">Enter your entry price, quantity and stop loss. Add a target if you want profits booked by themselves too.</div>
            )}
          </div>
        )}

        {details && (
          <div className="rounded-[20px] bg-soft p-4 animate-fade">
            {pv?.order_value && <Line label="Order value" value={inr(pv.order_value)} />}
            {pv?.risk_per_share && <Line label="Risk per share" value={inr(pv.risk_per_share)} cls="text-down" />}
            {pv?.total_risk && <Line label="Total risk" value={inr(pv.total_risk)} cls="text-down" />}
            {pv?.reward_per_share && <Line label="Reward per share" value={inr(pv.reward_per_share)} cls="text-up" />}
            {pv?.potential_reward && <Line label="Potential reward" value={inr(pv.potential_reward)} cls="text-up" />}
            {pv?.risk_reward && <Line label="Risk : Reward" value={`1 : ${pv.risk_reward}`} />}
            {pv?.estimated_net_reward && <Line label="Est. net reward" value={inr(pv.estimated_net_reward, true)} />}
            {pv && <Line label="Max risk per trade" value={inr(pv.max_risk_amount)} />}
            {!pv?.risk_per_share && <div className="text-[12px] lg:text-[13px] text-muted pt-1">Turn on Stop Loss and Take Profit to see risk and reward.</div>}
          </div>
        )}

        {pv?.warnings.filter((w) => !w.includes("will be queued")).map((w) => <div key={w} className="text-[13px] lg:text-[14px] text-[#b26a00] dark:text-[#e0a24a]">{w}</div>)}
        {(autoReady ? pv?.errors : [])?.map((w) => <div key={w} role="alert" className="text-[13px] lg:text-[14px] text-down">{w}</div>)}
        {pvError && <div role="alert" className="text-[13px] lg:text-[14px] text-down">{pvError}</div>}
        {result && <div role="status" className={`rounded-2xl px-4 py-3 text-[14px] lg:text-[15px] animate-fade ${result.ok ? "bg-buybg/70 text-buy" : "bg-sellbg/70 text-sell"}`}>{result.text}</div>}
      </div>

      {pv?.market && !pv.market.is_open && (
        <div className={`px-6 py-4 lg:px-4 lg:py-2.5 text-[15px] lg:text-[13px] ${pv.after_hours_mode === "REJECT" && validity === "DAY" ? "bg-sellbg/60 text-sell" : "bg-peach/70 text-[#7a4a00] dark:text-[#e0a24a]"}`}>
          <b className="font-medium">{pv.market.label}</b>{sessionHint(pv.market) ? ` · ${sessionHint(pv.market)} IST` : ""}.{" "}
          {pv.after_hours_mode === "REJECT" && validity === "DAY"
            ? "Orders can be placed only during market hours. Nothing will be bought and no money is deducted."
            : "Your order will be queued as an after-market order and executes only at a fresh live price after the open, never at the last close."}
        </div>
      )}
      {closedMsg && <MarketClosedDialog market={pv?.market} message={closedMsg} onClose={() => setClosedMsg(null)} />}
      <div className={`border-t border-line px-6 py-4 lg:px-4 lg:py-3 lg:shrink-0 flex items-center justify-between gap-4 bg-panel ${sheet ? "sticky bottom-0 pb-[calc(16px+env(safe-area-inset-bottom))]" : ""}`}>
        <div className="text-[14px] lg:text-[13px] leading-6 lg:leading-5 text-[#555] dark:text-[#a3a3a3]">
          <div>Est. balance: <span className="text-ink">{pv ? inr(pv.balance) : "₹0"}</span></div>
          {itype === "EQ" && product !== "INTRADAY"
            ? <div>Amount: <span className="text-ink">{pv?.order_value ? inr(pv.order_value) : "₹0"}</span></div>
            : <div title="Approximate fixed-percentage margin for F&O; full value for equity">Req margin: <span className="text-ink">{cash !== null ? inr(cash) : pv?.order_value ? inr(pv.order_value) : "₹0"}</span></div>}
          <div title="Estimate for the entry leg"><span className="underline underline-offset-2">Charges</span>: <span className="text-ink">{pv?.entry_charges ? inr(pv.entry_charges) : "₹0.00"}</span></div>
        </div>
        <button className={`btn min-w-[150px] lg:min-w-[120px] py-4 lg:py-3 text-[16.5px] lg:text-[17px] text-white ${buy ? "bg-buy hover:bg-[#0f5c39]" : "bg-sell hover:bg-[#a82e27]"}`}
                disabled={!canPlace} onClick={place}>
          {busy ? "Placing…" : isAuto ? (buy ? "Set auto buy" : "Set auto sell") : buy ? "Buy" : "Sell"}
        </button>
      </div>
    </div>
  );
}
