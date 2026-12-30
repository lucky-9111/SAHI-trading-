import { LineChart, Link2, Minus, Pencil, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { BriefcaseArt } from "../components/art";
import { EmptyState, Flash, PageTitle, Segmented, Sheet, Skeleton } from "../components/ui";
import { useAuth } from "../contexts/AuthContext";
import { api } from "../services/api";
import { inr, istTime, parseTime, pnlClass, price } from "../utils/format";
import { keyOfPosition, positionPnl } from "../utils/liveKpi";
import { useLiveLtps, useOrdersChanged } from "../utils/liveSocket";
import { chartUrl, displayName } from "../utils/names";

export interface PositionRow {
  id: number; symbol: string; side: string; product: string; quantity: number; avg_price: string;
  current_price: string | null; invested_amount: string; stop_loss: string | null; target: string | null;
  unrealized_pnl: string | null; pnl_pct: string | null; strategy: string; opened_at: string;
  instrument_type: string; lot_size: number; expiry: string | null; chart_symbol: string; chart_exchange: string; chart_fut?: string | null;
  exchange?: string; token?: string; entry_value?: string | null;
}
type View = "holdings" | "positions";
/** a position closed today (from the trade book) */
interface ClosedRow {
  id: number; symbol: string; side: string; quantity: number; entry_price: string; exit_price: string;
  net_pnl: string; exit_reason: string; exit_time: string; chart_symbol: string; chart_exchange: string; chart_fut?: string | null;
}
const istDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const isHolding = (p: PositionRow) => p.product === "DELIVERY" || p.product === "SWING";

function live(p: PositionRow, ltp?: number) {
  const pnl = positionPnl({ side: p.side, quantity: p.quantity, entry_value: p.entry_value, unrealized_pnl: p.unrealized_pnl }, ltp);
  const cur = ltp ?? (p.current_price ? Number(p.current_price) : null);
  const pct = pnl != null && Number(p.invested_amount) ? (pnl / Number(p.invested_amount)) * 100 : null;
  return { pnl, cur, pct };
}

function RiskToggle({ on, onChange, disabled }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} disabled={disabled}
      onClick={() => onChange(!on)}
      className={`relative h-7 w-[50px] shrink-0 rounded-full transition-colors disabled:opacity-50 ${on ? "bg-buy" : "bg-panel2"}`}>
      <span className={`absolute top-0.5 grid h-6 w-6 place-items-center rounded-full bg-white text-[11px] text-buy transition-transform ${on ? "translate-x-[22px]" : "translate-x-0.5"}`}>{on ? "✓" : ""}</span>
    </button>
  );
}

function ActionSheet({ p, ltp, accountId, onClose, onExited, onReload }:
  { p: PositionRow; ltp?: number; accountId: number; onClose: () => void; onExited: (msg: string) => void; onReload: () => void }) {
  const nav = useNavigate();
  const [qty, setQty] = useState(String(p.quantity));
  const [slOn, setSlOn] = useState(!!p.stop_loss);
  const [sl, setSl] = useState(p.stop_loss ?? "");
  const [slEdit, setSlEdit] = useState(false);
  const [tgOn, setTgOn] = useState(!!p.target);
  const [tg, setTg] = useState(p.target ?? "");
  const [tgEdit, setTgEdit] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `/api/accounts/${accountId}/positions/${p.id}`;
  const { pnl, cur, pct } = live(p, ltp);
  const step = p.instrument_type === "EQ" ? 1 : p.lot_size;
  const avg = Number(p.avg_price);
  const long = p.side === "BUY";
  const estLoss = slOn && sl && !Number.isNaN(Number(sl)) ? Math.abs((long ? avg - Number(sl) : Number(sl) - avg)) * p.quantity : null;
  const estGain = tgOn && tg && !Number.isNaN(Number(tg)) ? Math.abs((long ? Number(tg) - avg : avg - Number(tg))) * p.quantity : null;

  // PATCH the position's stop-loss / target to the given state and refresh the list behind the sheet
  const applyRisk = async (nextSlOn: boolean, nextSl: string, nextTgOn: boolean, nextTg: string) => {
    const slVal = nextSlOn && nextSl ? nextSl : undefined;
    const tgVal = nextTgOn && nextTg ? nextTg : undefined;
    setBusy(true); setErr(""); setNote("");
    try {
      await api(base, { method: "PATCH", json: {
        stop_loss: slVal, target: tgVal,
        clear_stop_loss: !slVal && !!p.stop_loss, clear_target: !tgVal && !!p.target,
      } });
      setNote("Saved");
      onReload();
    } catch (e) { setErr((e as Error).message); throw e; } finally { setBusy(false); }
  };
  const toggleSl = async (v: boolean) => {
    if (v && !sl) { setSlOn(true); setSlEdit(true); return; }   // turning on with no price: ask for one first
    const prev = slOn; setSlOn(v);
    try { await applyRisk(v, sl, tgOn, tg); } catch { setSlOn(prev); }
  };
  const toggleTg = async (v: boolean) => {
    if (v && !tg) { setTgOn(true); setTgEdit(true); return; }
    const prev = tgOn; setTgOn(v);
    try { await applyRisk(slOn, sl, v, tg); } catch { setTgOn(prev); }
  };
  const saveSl = async () => { try { await applyRisk(true, sl, tgOn, tg); setSlOn(true); setSlEdit(false); } catch { /* err shown */ } };
  const saveTg = async () => { try { await applyRisk(slOn, sl, true, tg); setTgOn(true); setTgEdit(false); } catch { /* err shown */ } };

  const exit = async () => {
    const n = Number(qty);
    setBusy(true); setErr("");
    try {
      // the backend places a MARKET exit order: it executes now at a fresh price, or waits for the next open / is rejected while closed
      const r = await api<{ order: { id: number; status: string; reject_reason: string | null }; trade: { net_pnl: string; exit_price: string } | null }>(
        `${base}/exit`, { method: "POST", json: { quantity: n < p.quantity ? n : undefined } });
      if (r.trade) onExited(`Exited ${n} ${p.symbol} at ${inr(r.trade.exit_price)} · net ${inr(r.trade.net_pnl, true)}`);
      else if (r.order.status === "REJECTED") throw new Error(`Exit rejected: ${r.order.reject_reason}`);
      else onExited(`Exit order #${r.order.id} for ${n} ${p.symbol} is pending — it executes at a live price when the market opens.`);
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };

  const isFno = p.instrument_type !== "EQ";
  return (
    <Sheet open onClose={onClose} label={`${p.symbol} position`}>
      <div className="px-5 pt-1 pb-6 space-y-5">
        {/* header */}
        <div>
          <div className="flex items-center gap-2">
            <span className="text-[20px] lg:text-[22px] font-medium">{displayName(p.symbol)}</span>
            <Link to={chartUrl(p)} aria-label="Open chart" className="text-muted hover:text-ink"><LineChart size={18} /></Link>
          </div>
          <div className="mt-0.5 text-[14px] text-muted">{p.exchange} · {p.product === "INTRADAY" ? "Intraday" : "Normal"} · LTP <b className="font-medium text-ink">{price(cur)}</b></div>
        </div>

        {/* summary */}
        <div className="card px-5 py-4">
          <div className="grid grid-cols-2 gap-y-4">
            <div><div className="text-[13px] text-muted">Net qty</div><div className="text-[18px] font-medium">{long ? "+" : "−"}{Math.abs(p.quantity)}</div></div>
            <div><div className="text-[13px] text-muted">Avg price</div><div className="text-[18px] font-medium">{price(p.avg_price)}</div></div>
            <div><div className="text-[13px] text-muted">Total P&amp;L</div><div className={`text-[18px] font-medium ${pnl != null ? pnlClass(pnl) : ""}`}>{pnl != null ? inr(pnl, true) : "—"}{pct != null && <span className="text-[12px]"> ({pct.toFixed(2)}%)</span>}</div></div>
            <div><div className="text-[13px] text-muted">Unrealised</div><div className={`text-[18px] font-medium ${pnl != null ? pnlClass(pnl) : ""}`}>{pnl != null ? inr(pnl, true) : "—"}</div></div>
          </div>
        </div>

        {/* stop loss */}
        <div>
          <div className="mb-2 text-[15px] font-medium">Protect this position</div>
          <div className="card px-4 py-3.5">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-2.5"><span className="grid h-7 w-7 place-items-center rounded-lg bg-sellbg text-[11px] font-semibold text-sell">SL</span><span className="text-[16px] font-medium">Stop Loss</span></span>
              <span className="flex items-center gap-2.5">
                {slOn && <button aria-label="Edit stop loss" className="grid h-9 w-9 place-items-center rounded-full bg-panel2 hover:bg-panel" onClick={() => setSlEdit((v) => !v)}><Pencil size={16} /></button>}
                <RiskToggle on={slOn} disabled={busy} onChange={toggleSl} />
              </span>
            </div>
            {slOn && !slEdit && (
              <div className="mt-3 grid grid-cols-4 border-t border-line pt-3 text-center">
                <div><div className="text-[12px] text-muted">Trg</div><div className="text-[15px] font-medium">{sl ? price(sl) : "—"}</div></div>
                <div><div className="text-[12px] text-muted">Price</div><div className="text-[15px] font-medium">Mkt</div></div>
                <div><div className="text-[12px] text-muted">Qty</div><div className="text-[15px] font-medium">{p.quantity}</div></div>
                <div><div className="text-[12px] text-muted">Est. loss</div><div className="text-[15px] font-medium text-sell">{estLoss != null ? inr(estLoss) : "—"}</div></div>
              </div>
            )}
            {slOn && slEdit && (
              <div className="mt-3 flex items-center gap-2 border-t border-line pt-3">
                <input className="input text-right" type="number" step="0.05" value={sl} autoFocus onChange={(e) => setSl(e.target.value)} placeholder={`SL trigger (${long ? "below" : "above"} ${price(avg)})`} />
                <button className="btn bg-buy px-4 text-white" disabled={busy || !sl} onClick={saveSl}>Set</button>
              </div>
            )}
          </div>
        </div>

        {/* take profit */}
        <div className="card px-4 py-3.5">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-2.5"><span className="grid h-7 w-7 place-items-center rounded-lg bg-buybg text-[11px] font-semibold text-buy">TP</span><span className="text-[16px] font-medium">Take Profit</span></span>
            <span className="flex items-center gap-2.5">
              {tgOn && <button aria-label="Edit target" className="grid h-9 w-9 place-items-center rounded-full bg-panel2 hover:bg-panel" onClick={() => setTgEdit((v) => !v)}><Pencil size={16} /></button>}
              <RiskToggle on={tgOn} disabled={busy} onChange={toggleTg} />
            </span>
          </div>
          {tgOn && !tgEdit && (
            <div className="mt-3 grid grid-cols-4 border-t border-line pt-3 text-center">
              <div><div className="text-[12px] text-muted">Trg</div><div className="text-[15px] font-medium">{tg ? price(tg) : "—"}</div></div>
              <div><div className="text-[12px] text-muted">Price</div><div className="text-[15px] font-medium">Mkt</div></div>
              <div><div className="text-[12px] text-muted">Qty</div><div className="text-[15px] font-medium">{p.quantity}</div></div>
              <div><div className="text-[12px] text-muted">Est. gain</div><div className="text-[15px] font-medium text-buy">{estGain != null ? inr(estGain) : "—"}</div></div>
            </div>
          )}
          {tgOn && tgEdit && (
            <div className="mt-3 flex items-center gap-2 border-t border-line pt-3">
              <input className="input text-right" type="number" step="0.05" value={tg} autoFocus onChange={(e) => setTg(e.target.value)} placeholder={`Target (${long ? "above" : "below"} ${price(avg)})`} />
              <button className="btn bg-buy px-4 text-white" disabled={busy || !tg} onClick={saveTg}>Set</button>
            </div>
          )}
        </div>

        {/* partial-exit quantity */}
        <div className="flex items-center justify-between">
          <span className="text-[15px] text-muted">Exit quantity</span>
          <div className="flex items-center rounded-full bg-panel2 px-2 py-1">
            <button aria-label="Less" className="grid h-10 w-10 place-items-center rounded-full hover:bg-panel/70 active:bg-panel" onClick={() => setQty(String(Math.max(step, Number(qty) - step)))}><Minus size={18} /></button>
            <input aria-label="Exit quantity" className="w-16 bg-transparent text-center text-[16px] font-medium outline-none" type="number" value={qty} onChange={(e) => setQty(e.target.value)} />
            <button aria-label="More" className="grid h-10 w-10 place-items-center rounded-full hover:bg-panel/70 active:bg-panel" onClick={() => setQty(String(Math.min(p.quantity, Number(qty) + step)))}><Plus size={18} /></button>
          </div>
        </div>

        {err && <div role="alert" className="text-[13px] lg:text-[14px] text-sell">{err}</div>}
        {note && !err && <div role="status" className="text-[13px] text-buy">{note}</div>}

        {isFno && (
          <Link to={chartUrl(p)} className="flex items-center justify-center gap-2 rounded-xl bg-panel2 py-3 text-[14px] text-muted hover:text-ink"><Link2 size={16} /> Option chain &amp; chart</Link>
        )}

        <div className="grid grid-cols-2 gap-3">
          <button className="btn bg-buy py-3.5 text-[15.5px] text-white disabled:opacity-60" disabled={busy} onClick={() => nav(chartUrl(p))}>Add</button>
          <button className="btn bg-sell py-3.5 text-[15.5px] text-white disabled:opacity-60" disabled={busy || !(Number(qty) > 0)} onClick={exit}>
            {busy ? "Please wait…" : Number(qty) < p.quantity ? `Exit ${qty}` : "Exit"}
          </button>
        </div>
      </div>
    </Sheet>
  );
}

export default function PositionsPage() {
  const { accountId, refreshAccounts } = useAuth();
  const nav = useNavigate();
  const [rows, setRows] = useState<PositionRow[] | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [view, setView] = useState<View>("holdings");
  const [picked, setPicked] = useState<PositionRow | null>(null);
  const [closed, setClosed] = useState<ClosedRow[]>([]);

  const load = useCallback(() => {
    if (!accountId) return;
    api<PositionRow[]>(`/api/accounts/${accountId}/positions`).then((r) => {
      setRows(r); setError("");
      setView((v) => (r.length && !r.some((p) => (v === "holdings" ? isHolding(p) : !isHolding(p))) ? (v === "holdings" ? "positions" : "holdings") : v));
    }).catch((e) => setError(e.message));
    // positions closed today stay listed (with booked P&L) until the day ends
    api<ClosedRow[]>(`/api/accounts/${accountId}/trades`).then((t) => {
      const today = istDay(new Date());
      setClosed(t.filter((x) => istDay(parseTime(x.exit_time)) === today));
    }).catch(() => { /* the open positions still show */ });
  }, [accountId]);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);
  useOrdersChanged(load);

  const keys = useMemo(() => (rows ?? []).map((p) => keyOfPosition({ exchange: p.exchange, token: p.token })).filter(Boolean), [rows]);
  const ltps = useLiveLtps(keys);
  const ltpOf = (p: PositionRow) => ltps[keyOfPosition({ exchange: p.exchange, token: p.token })];
  const shown = (rows ?? []).filter((p) => (view === "holdings" ? isHolding(p) : !isHolding(p)));
  const totals = shown.reduce((a, p) => {
    const { pnl, cur } = live(p, ltpOf(p));
    a.invested += Number(p.invested_amount);
    a.pnl += pnl ?? 0;
    a.value += cur != null ? cur * p.quantity : Number(p.entry_value ?? 0);
    return a;
  }, { invested: 0, pnl: 0, value: 0 });

  if (!accountId) return <div className="p-6 text-muted">Create a portfolio first.</div>;
  return (
    <div className="lg:max-w-[820px]">
      <PageTitle>Portfolio</PageTitle>
      <div className="px-4 lg:px-0"><Segmented value={view} onChange={setView} items={[["holdings", "Holdings"], ["positions", "Positions"]]} /></div>
      {error && <div role="alert" className="mx-4 lg:mx-0 mt-3 rounded-2xl bg-sellbg/60 px-4 py-3 text-[14px] lg:text-[15px] text-sell">{error}</div>}
      {msg && <div role="status" className="mx-4 lg:mx-0 mt-3 rounded-2xl bg-buybg/70 px-4 py-3 text-[14px] lg:text-[15px] text-buy animate-fade">{msg}</div>}
      {rows === null ? <div className="px-4 lg:px-0"><Skeleton rows={4} /></div> : shown.length === 0 ? (view === "positions" && closed.length ? null :
        <EmptyState art={<BriefcaseArt />} title={view === "holdings" ? "You don’t have any investments" : "You don’t have any open positions"}
                    text="Add funds to place your first trade." action={<button className="btn-pill" onClick={() => nav("/funds")}>Add money</button>} />
      ) : (
        <div className="px-4 lg:px-0 animate-fade">
          <div className="card mt-5 px-5 py-4">
            <div className="flex justify-between text-[13px] lg:text-[14px] text-muted"><span>{view === "holdings" ? "Current value" : "Position value"}</span><span>Invested</span></div>
            <div className="flex justify-between text-[17px] lg:text-[20px] font-medium mt-0.5"><Flash value={totals.value}>{inr(totals.value)}</Flash><span>{inr(totals.invested)}</span></div>
            <div className="h-px bg-line my-3" />
            <div className="flex justify-between items-baseline"><span className="text-[14px] lg:text-[15px] text-muted">Unrealised P&amp;L</span>
              <span className={`text-[16px] lg:text-[18px] font-medium ${pnlClass(totals.pnl)}`}><Flash value={totals.pnl}>{inr(totals.pnl, true)}</Flash>
                {totals.invested > 0 && <span className="text-[13px] lg:text-[14px] ml-1">({((totals.pnl / totals.invested) * 100).toFixed(2)}%)</span>}</span></div>
          </div>
          <div className="mt-2">
            {shown.map((p) => {
              const { pnl, cur, pct } = live(p, ltpOf(p));
              const lots = p.instrument_type !== "EQ" ? ` · ${p.quantity / p.lot_size} lot` : "";
              return (
                <button key={p.id} className="w-full text-left row row-hl active:bg-soft transition-colors" onClick={() => setPicked(p)}>
                  <div className="min-w-0">
                    <div className="row-name">{displayName(p.symbol)}</div>
                    <div className="row-sub">{p.side === "SELL" ? "Short · " : ""}{p.quantity} qty{lots} · avg {price(p.avg_price)}{p.stop_loss ? ` · SL ${price(p.stop_loss)}` : ""}{p.target ? ` · Target ${price(p.target)}` : ""}</div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className={`row-price ${pnl != null ? pnlClass(pnl) : ""}`}><Flash value={pnl}>{pnl != null ? inr(pnl, true) : "—"}</Flash></div>
                    <div className="row-chg text-muted">LTP <Flash value={cur}>{price(cur)}</Flash>{pct != null && <span className={`ml-1 ${pnlClass(pct)}`}>({pct.toFixed(2)}%)</span>}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {rows !== null && view === "positions" && closed.length > 0 && (
        <div className="px-4 lg:px-0 mt-6 animate-fade">
          <div className="flex justify-between items-baseline px-1">
            <span className="text-[15px] lg:text-[16px] font-medium">Closed today</span>
            <span className="text-[13px] lg:text-[14px] text-muted">Booked <span className={`font-medium ${pnlClass(closed.reduce((a, t) => a + Number(t.net_pnl), 0))}`}>
              {inr(closed.reduce((a, t) => a + Number(t.net_pnl), 0), true)}</span></span>
          </div>
          <div className="mt-1">
            {closed.map((t) => (
              <Link key={t.id} to={chartUrl(t)} className="row row-hl active:bg-soft opacity-80">
                <div className="min-w-0">
                  <div className="row-name">{displayName(t.symbol)} <span className="text-[11.5px] text-faint font-normal">CLOSED</span></div>
                  <div className="row-sub">{t.side === "SELL" ? "Short · " : ""}{t.quantity} qty · {price(t.entry_price)} → {price(t.exit_price)} · {t.exit_reason.replace("_", " ").toLowerCase()} · {istTime(t.exit_time, { hour: "2-digit", minute: "2-digit" })}</div>
                </div>
                <div className="text-right shrink-0">
                  <div className={`row-price ${pnlClass(t.net_pnl)}`}>{inr(t.net_pnl, true)}</div>
                  <div className="row-chg text-muted">booked</div>
                </div>
              </Link>
            ))}
          </div>
        </div>
      )}
      {picked && (
        <ActionSheet p={picked} ltp={ltpOf(picked)} accountId={accountId} onClose={() => setPicked(null)}
                     onReload={() => { load(); refreshAccounts(); }}
                     onExited={(m) => { setPicked(null); setMsg(m); load(); refreshAccounts(); setTimeout(() => setMsg(""), 5000); }} />
      )}
    </div>
  );
}
