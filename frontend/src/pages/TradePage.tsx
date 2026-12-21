import { ChevronRight, EllipsisVertical, Search, Zap } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import type { PriceLine } from "../charts/CandleChart";
import ChartView, { type PlusAction } from "../charts/ChartView";

/** the side-by-side order panel exists only from Tailwind's lg (1400px): phones and iPads (up to 1366px) use the order sheet */
const isDesktop = () => typeof window !== "undefined" && window.matchMedia("(min-width: 1400px)").matches;
import { ChartArt } from "../components/art";
import FuturesSheet, { futureName, type FutureRow } from "../components/FuturesSheet";
import type { QuoteRow } from "../components/market";
import OrderPanel from "../components/OrderPanel";
import { openSearch } from "../components/search";
import StrategyContext, { useSymbolContext } from "../components/StrategyContext";
import { LiveSnapshot, MarketDepth, SimilarStocks, ToolTiles, useSnapshot, type Tile } from "../components/StockSections";
import { BackBar, EmptyState, Flash, Sheet, Tabs } from "../components/ui";
import OptionChainScreen from "../components/OptionChainScreen";
import OptionsAnalyticsSheet from "../components/OptionsAnalyticsSheet";
import { useAuth } from "../contexts/AuthContext";
import { ApiError, api } from "../services/api";
import { changeText, inr, pnlClass, price } from "../utils/format";
import { useLiveRows, useLiveTick } from "../utils/liveSocket";
import { displayName, pushRecent } from "../utils/names";

const INDEX_NAMES = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX"];
// indices with no F&O here (no BSE derivatives): their page charts the index itself
const NO_FNO_INDEX: Record<string, string> = { SENSEX: "BSE" };

type Future = FutureRow;
interface Fno {
  underlying: string; is_index: boolean; spot: string | null; chart_symbol: string; chart_exchange: string;
  /** the spot's live feed key (index, stock or commodity future) */
  spot_exchange?: string | null; spot_token?: string | null; spot_prev_close?: string | null;
  lot_size: number; futures: Future[]; option_expiries: string[];
}
interface Leg { instrument_id: number; symbol: string; lot_size: number; ltp: string | null; pct: string | null; token?: string; exchange?: string }
type Seg = "equity" | "futures" | "options";
interface Contract { symbol: string; exchange: string; itype: "EQ" | "FUT" | "OPT"; lot: number; token?: string; pct?: string | null; label: string }

/** Desktop: the chart fills most of the screen height; phones use 300 px (the RSI pane and tools sit under it). */
function useChartHeight(): number {
  const calc = () => (typeof window !== "undefined" && window.innerWidth >= 1024 ? Math.max(420, Math.min(760, window.innerHeight - 420)) : 300);
  const [h, setH] = useState(calc);
  useEffect(() => {
    const on = () => setH(calc());
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return h;
}

export default function TradePage() {
  const chartH = useChartHeight();
  const [params] = useSearchParams();
  const symbol = params.get("symbol");
  const exchange = params.get("exchange") ?? "NSE";
  const futParam = params.get("fut");        // a futures contract of this stock picked from the Futures sheet
  const viewParam = params.get("view");      // "options": open on the option chain
  const nav = useNavigate();
  const stockUrl = `/trade?symbol=${encodeURIComponent(symbol ?? "")}&exchange=${exchange}`;
  const { accounts, accountId } = useAuth();
  const isCommodity = exchange === "MCX" || exchange === "NCOM";    // NCOM: NSE commodities (CRUDEOILNSE)
  const isIndexU = !!symbol && INDEX_NAMES.includes(symbol);   // NIFTY, BANKNIFTY... (not tradable itself)
  const isStock = !!symbol && !isIndexU && !isCommodity;

  const [quote, setQuote] = useState<QuoteRow | null>(null);
  const [note, setNote] = useState("");
  const [noteBad, setNoteBad] = useState(false);
  const [fno, setFno] = useState<Fno | null>(null);
  const [seg, setSeg] = useState<Seg>("equity");
  const [futSym, setFutSym] = useState<string | null>(null);
  const [leg, setLeg] = useState<Leg & { label: string } | null>(null);
  const [fnoError, setFnoError] = useState("");
  const [ctxKey, setCtxKey] = useState(0);
  const [sheet, setSheet] = useState<"BUY" | "SELL" | null>(null);
  // an order started from the chart's (+): its side, LIMIT / SL-M and the tapped price (pre-filled in the order panel)
  const [pre, setPre] = useState<{ side: "BUY" | "SELL"; type: "LIMIT" | "SL-M"; price: number } | null>(null);
  const [deskSide, setDeskSide] = useState<"BUY" | "SELL">("BUY");
  const [saved, setSaved] = useState(false);
  const [futuresOpen, setFuturesOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tab, setTab] = useState<"chart" | "analytics" | "fundamentals">("chart");
  useEffect(() => { setTab("chart"); setMenuOpen(false); setSaved(false); }, [symbol]);
  const ctx = useSymbolContext(symbol ?? "", exchange, ctxKey);

  useEffect(() => { if (symbol) pushRecent(symbol, exchange); }, [symbol, exchange]);

  const flash = (msg: string, bad = false) => {
    setNote(msg); setNoteBad(bad);
    setTimeout(() => setNote(""), 3500);
  };
  const onLineDrag = async (id: string, level: number): Promise<boolean> => {
    const [kind, pid] = id.split(":");
    try {
      await api(`/api/accounts/${accountId}/positions/${pid}`, { method: "PATCH", json: kind === "sl" ? { stop_loss: level } : { target: level } });
      flash(`${kind === "sl" ? "Stop loss" : "Target"} moved to ${price(level)}`);
      setCtxKey((k) => k + 1);
      return true;
    } catch (e) {
      flash((e as Error).message, true);
      return false;
    }
  };

  useEffect(() => {
    if (!symbol || !isStock) return;
    let stop = false;
    const load = () => api<QuoteRow>(`/api/market/quote/${symbol}?exchange=${exchange}`).then((q) => !stop && setQuote(q)).catch(() => {});
    setQuote(null); load();
    const t = setInterval(load, 15000);
    return () => { stop = true; clearInterval(t); };
  }, [symbol, exchange, isStock]);
  const [liveQuote] = useLiveRows(quote ? [quote] : []);

  useEffect(() => {
    if (!symbol) return;
    let stop = false;
    setFno(null); setFnoError(""); setLeg(null); setFutSym(null);
    setSeg("equity");
    api<Fno>(`/api/derivatives/${symbol}/expiries`).then((d) => {
      if (stop) return;
      setFno(d);
      setFutSym(d.futures[0]?.symbol ?? null);
    }).catch((e) => { if (!stop && !(e instanceof ApiError && e.status === 404)) setFnoError(e.message); });
    return () => { stop = true; };
  }, [symbol]);

  // The URL decides the view: the chart itself, one of its futures (&fut=), or its option chain (&view=options).
  // A commodity has no spot market: its page is its near-month future unless another contract is picked.
  useEffect(() => {
    if (!fno) return;
    if (futParam && fno.futures.some((f) => f.symbol === futParam)) { setFutSym(futParam); setSeg("futures"); }
    else if (viewParam === "options" && fno.option_expiries.length) setSeg("options");
    else if (isCommodity && fno.futures.length) { setFutSym(fno.futures[0].symbol); setSeg("futures"); }
    else setSeg("equity");
    setLeg(null);
  }, [fno, futParam, viewParam, isCommodity]);


  const fut = fno?.futures.find((f) => f.symbol === futSym);
  const futLive = useLiveTick(fut?.exchange ?? "NFO", fut?.token);
  // the underlying's spot, tick by tick (an index has no quote row: without this it stayed at the price the page opened with)
  const spotLive = useLiveTick(fno?.spot_exchange ?? undefined, fno?.spot_token ?? undefined);
  const fnoSpot = spotLive.fresh && spotLive.tick ? spotLive.tick.ltp : fno?.spot != null ? Number(fno.spot) : null;
  // contract page: a future picked from the Futures sheet (or a commodity's near-month contract)
  const futureMode = seg === "futures" && !!fut && (fut.symbol === futParam || (isCommodity && !futParam));
  const futLtp = futLive.fresh && futLive.tick ? futLive.tick.ltp : fut?.ltp != null ? Number(fut.ltp) : null;
  const futPrev = fut?.prev_close ? Number(fut.prev_close) : null;
  const futChange = futLtp != null && futPrev ? futLtp - futPrev : fut?.change != null ? Number(fut.change) : null;
  const futPct = futLtp != null && futPrev && futChange != null ? (futChange / futPrev) * 100 : fut?.pct != null ? Number(fut.pct) : null;
  // a future or the option chain is a sub-view with its own URL; the underlying row leads back (not for commodities)
  const subView = (futureMode && !isCommodity) || seg === "options";
  const openFuture = (f: Future) => nav(`${stockUrl}&fut=${encodeURIComponent(f.symbol)}`, { replace: subView || !!futParam });
  const openOptions = () => { if (seg !== "options") nav(`${stockUrl}&view=options`, { replace: subView }); };
  const snap = useSnapshot(
    seg === "options" ? null : futureMode ? fut!.symbol : isStock ? symbol : isIndexU ? symbol : null,
    futureMode ? fut!.exchange ?? "NFO" : isIndexU ? "NSE" : exchange,
  );
  // Your entry / SL / target on the chart, for the instrument the chart shows: the stock itself, or the futures
  // contract on a contract page (a futures position never draws on the stock's chart: its prices differ by the basis)
  const linesFor = futureMode ? fut!.symbol : isStock && seg === "equity" ? symbol : null;
  const lines = useMemo<PriceLine[]>(() => {
    if (!ctx || !linesFor) return [];
    return ctx.positions.filter((p) => p.symbol === linesFor).flatMap((p): PriceLine[] => {
      const base = { side: p.side, qty: p.quantity, entry: Number(p.avg_price) };
      const pnl = p.unrealized_pnl != null ? ` · ${inr(p.unrealized_pnl, true)}` : "";
      return [
        { price: Number(p.avg_price), color: "#2563eb", title: `${p.side === "BUY" ? "BUY" : "SELL"} ${p.quantity} · ${p.strategy}${pnl}` },
        // drag these up / down on the chart to trail the stop loss or move the target
        ...(p.stop_loss ? [{ price: Number(p.stop_loss), color: "#d33a3a", title: "SL", dashed: true, drag: { id: `sl:${p.id}`, label: "SL", ...base } }] : []),
        ...(p.target ? [{ price: Number(p.target), color: "#1a9a6b", title: "Target", dashed: true, drag: { id: `tg:${p.id}`, label: "Target", ...base } }] : []),
      ];
    });
  }, [ctx, linesFor]);
  const futLabel = (f: Future) => futureName(isCommodity ? displayName(fno?.underlying ?? symbol ?? "") : fno?.underlying ?? symbol ?? "", f.expiry);

  const addToWatchlist = async () => {
    try {
      const lists = await api<{ id: number }[]>("/api/watchlists");
      await api(`/api/watchlists/${lists[0].id}/items`, { method: "POST", json: { symbol, exchange } });
      setSaved(true); flash(`${displayName(symbol ?? "")} added to your watchlist`);
    } catch (e) { flash((e as Error).message, true); }
  };

  if (accounts.length === 0) return <div className="p-6 text-muted">Create a virtual portfolio on Home first.</div>;
  if (!symbol) {
    return (
      <div className="lg:max-w-[720px]">
        <div className="px-4 lg:px-0 pt-5 pb-2"><h1 className="page-title">Trade</h1></div>
        <EmptyState art={<ChartArt />} title="Search a stock, index or commodity" text="Its chart and order panel open here."
                    action={<button className="btn-pill" onClick={() => openSearch()}>Search</button>} />
      </div>
    );
  }

  // a stock charts itself; an index charts its spot index; a future (or a commodity) charts the contract
  const chartSymbol = futureMode ? fut!.symbol : isStock && seg === "equity" ? symbol : fno?.chart_symbol ?? (NO_FNO_INDEX[symbol ?? ""] ? symbol : null);
  const chartExchange = futureMode ? fut!.exchange ?? "NFO" : isStock && seg === "equity" ? exchange : fno?.chart_exchange ?? NO_FNO_INDEX[symbol ?? ""] ?? exchange;
  // an index: price and day change from its snapshot (polled), the F&O spot until that arrives
  const idxNow = !isIndexU ? null : spotLive.fresh && spotLive.tick ? spotLive.tick.ltp : snap?.ltp ?? null;
  const idxPrev = snap?.prev_close ?? (fno?.spot_prev_close != null ? Number(fno.spot_prev_close) : null);
  const idxChange = idxNow != null && idxPrev ? idxNow - idxPrev : null;
  const idxPct = idxChange != null && idxPrev ? (idxChange / idxPrev) * 100 : null;
  const headPrice = futureMode ? futLtp : isStock ? liveQuote?.ltp : idxNow ?? fnoSpot;

  const contract: Contract | null =
    seg === "equity" && isStock ? { symbol, exchange, itype: "EQ", lot: 1, token: liveQuote?.token, pct: liveQuote?.pct, label: displayName(symbol) }
      : seg === "futures" && fut ? { symbol: fut.symbol, exchange: fut.exchange ?? "NFO", itype: "FUT", lot: fut.lot_size, token: fut.token, pct: fut.pct, label: fut.symbol }
        : seg === "options" && leg ? { symbol: leg.symbol, exchange: leg.exchange ?? "NFO", itype: "OPT", lot: leg.lot_size, token: leg.token, pct: leg.pct, label: leg.label }
          : null;
  const panel = (side: "BUY" | "SELL", inSheet: boolean) => contract && (
    <OrderPanel key={contract.symbol + side + inSheet + (pre && pre.side === side ? pre.type + pre.price : "")} symbol={contract.symbol} exchange={contract.exchange}
                lotSize={contract.lot} itype={contract.itype}
                pct={contract.pct} token={contract.token} initialSide={side} sheet={inSheet}
                initialType={pre && pre.side === side ? pre.type : undefined} initialPrice={pre && pre.side === side ? pre.price : undefined}
                onDone={() => setCtxKey((k) => k + 1)}
                onPlaced={inSheet ? (text) => { setSheet(null); flash(text); } : undefined} />
  );

  // depth and live snapshot: the stock, the future on screen, or the index (snapshot only); not on the option chain
  const snapSym = seg === "options" ? null : futureMode ? fut!.symbol : isStock ? symbol : isIndexU ? symbol : null;
  // the chart's (+), as in the SAHI app: "Buy 65 at 25,873.00 TRG" (above the price: a stop / trigger order) or "LMT" (below: a limit).
  // Only when the chart shows the contract itself (a stock or its future; an index chart has no order rows, only the line).
  const plusActions = (at: number): PlusAction[] => {
    if (!contract || contract.symbol !== chartSymbol) return [];
    const ltp = headPrice != null ? Number(headPrice) : null;
    const typeFor = (side: "BUY" | "SELL"): "LIMIT" | "SL-M" => ltp == null ? "LIMIT" : (side === "BUY" ? at > ltp : at < ltp) ? "SL-M" : "LIMIT";
    const row = (side: "BUY" | "SELL"): PlusAction => {
      const type = typeFor(side);
      return { key: side, badge: side === "BUY" ? "B" : "S", label: `${side === "BUY" ? "Buy" : "Sell"} ${contract.lot} at ${price(at)} ${type === "SL-M" ? "TRG" : "LMT"}`,
               onClick: () => { setPre({ side, type, price: at }); if (!isDesktop()) setSheet(side); } };
    };
    return [row("BUY"), row("SELL")];
  };
  const comingSoon = (what: string) => flash(`${what} is coming soon`);
  const tiles: Tile[] = [
    ...(isStock ? [{ key: "stockScalper", label: <>Stock<br />Scalper</>, onClick: () => comingSoon("Stock Scalper") }] : []),
    ...(fno && fno.futures.length ? [{ key: "futures", label: "Futures", onClick: () => setFuturesOpen(true) }] : []),
    ...(fno && fno.option_expiries.length ? [
      { key: "optionChain", label: <>Option<br />Chain</>, onClick: () => { openOptions(); window.scrollTo({ top: 0, behavior: "smooth" }); } },
      { key: "optionsScalper", label: <>Options<br />Scalper</>, onClick: () => nav(`/scalper?symbol=${encodeURIComponent(fno.underlying)}`) },
    ] : []),
  ];

  const title = (
    <div className="min-w-0">
      <button onClick={() => openSearch()} className="text-[15.5px] lg:text-[26px] leading-tight lg:leading-normal underline underline-offset-4 decoration-1 truncate max-w-full text-left">
        {futureMode && fno ? futLabel(fut!) : liveQuote?.name ?? displayName(symbol)}
      </button>
      <div className="flex items-baseline gap-1.5 lg:gap-2 text-[17px] lg:text-[19px] whitespace-nowrap overflow-hidden">
        <span className="font-medium"><Flash value={headPrice}>{headPrice != null ? price(headPrice) : "—"}</Flash></span>
        {futureMode
          ? futChange != null && <span className={`text-[14.5px] lg:text-[19px] truncate ${pnlClass(futChange)}`}>{changeText(futChange.toFixed(2), futPct != null ? futPct.toFixed(2) : null)}</span>
          : isStock ? liveQuote && <span className={`text-[14.5px] lg:text-[19px] truncate ${pnlClass(liveQuote.change ?? 0)}`}>{changeText(liveQuote.change, liveQuote.pct)}</span>
            : idxChange != null && <span className={`text-[14.5px] lg:text-[19px] truncate ${pnlClass(idxChange)}`}>{changeText(idxChange.toFixed(2), idxPct!.toFixed(2))}</span>}
        <span className="text-muted text-[14px] lg:text-[15px] shrink-0">{isCommodity ? (exchange === "NCOM" ? "NSE" : "MCX") : futureMode ? "NSE" : isIndexU ? "Index" : exchange}</span>
      </div>
    </div>
  );

  const orderSheet = (
    <Sheet open={!!sheet && !!contract} onClose={() => { setSheet(null); setPre(null); }} label="Place order">
      {sheet && panel(sheet, true)}
    </Sheet>
  );

  // Option Chain: its own screen (no chart), like the broker app
  if (seg === "options" && fno) {
    return (
      <div className="lg:grid lg:grid-cols-[1fr_360px] lg:gap-5 lg:items-start">
        <div className="min-w-0">
          {/* spot: the live tick; without one (feed down) the chain's own spot, reloaded every 15 s */}
          <OptionChainScreen underlying={fno.underlying} title={isIndexU || isCommodity ? displayName(symbol) : symbol} venue={isCommodity ? exchange : "NSE"}
                             spot={isStock ? (liveQuote?.ltp != null ? Number(liveQuote.ltp) : null) : spotLive.fresh && spotLive.tick ? spotLive.tick.ltp : null}
                             change={isStock && liveQuote?.change != null ? Number(liveQuote.change) : null}
                             pct={isStock && liveQuote?.pct != null ? Number(liveQuote.pct) : null}
                             prevClose={fno.spot_prev_close != null ? Number(fno.spot_prev_close) : null}
                             expiries={fno.option_expiries}
                             onChart={() => nav(stockUrl, { replace: true })} onSearch={() => openSearch()}
                             onScalper={() => nav(`/scalper?symbol=${encodeURIComponent(fno.underlying)}`)}
                             onTrade={(l, side, pp) => { setLeg(l); setDeskSide(side); setPre(pp ? { side, ...pp } : null); if (!isDesktop()) setSheet(side); }} />
        </div>
        <div className="hidden lg:block lg:sticky lg:top-[96px] lg:mt-[64px]">
          {contract ? panel(deskSide, false) : <div className="card p-6 text-[14px] lg:text-[15px] text-muted">Tap a call or put price, then Buy or Sell.</div>}
        </div>
        {orderSheet}
      </div>
    );
  }

  return (
    <div className="pb-[calc(84px+env(safe-area-inset-bottom))] lg:pb-0">
      {/* phone header */}
      <div className="lg:hidden sticky top-0 z-30 bg-panel">
        <BackBar title={title} right={<>
          <button aria-label="Search" className="h-10 w-10 grid place-items-center rounded-full transition-colors active:bg-soft" onClick={() => openSearch()}><Search size={23} strokeWidth={1.8} /></button>
          <button aria-label="More" className="h-10 w-9 grid place-items-center rounded-full transition-colors active:bg-soft" onClick={() => setMenuOpen(!menuOpen)}><EllipsisVertical size={23} strokeWidth={2} /></button>
        </>} />
        {menuOpen && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
            <div className="fixed right-3 top-14 z-50 w-56 rounded-2xl bg-pop shadow-float border border-line py-1.5 animate-fade">
              {isStock && <button className="w-full text-left px-4 py-3 text-[15.5px] active:bg-soft disabled:text-muted" disabled={saved}
                                  onClick={() => { setMenuOpen(false); addToWatchlist(); }}>{saved ? "Added to watchlist" : "Add to watchlist"}</button>}
              <button className="w-full text-left px-4 py-3 text-[15.5px] active:bg-soft" onClick={() => { setMenuOpen(false); nav("/positions"); }}>My positions</button>
              <button className="w-full text-left px-4 py-3 text-[15.5px] active:bg-soft" onClick={() => { setMenuOpen(false); nav("/order-book"); }}>Order book</button>
            </div>
          </>
        )}
      </div>
      {/* desktop header */}
      <div className="hidden lg:flex items-end justify-between gap-4 mb-2">
        {title}
        {isStock && <button className="btn-ghost" disabled={saved} onClick={addToWatchlist}>{saved ? "Added to watchlist" : "Add to watchlist"}</button>}
      </div>
      {/* Chart · Options analytics · Fundamentals */}
      <div className="sticky top-14 lg:static z-20 bg-panel">
        <Tabs size="lg" value={tab} onChange={setTab} className="lg:mb-1"
              items={[
                { value: "chart" as const, label: "Chart" },
                ...(fno && fno.option_expiries.length ? [{ value: "analytics" as const, label: "Options analytics" }] : []),
                ...(isStock ? [{ value: "fundamentals" as const, label: "Fundamentals" }] : []),
              ]} />
      </div>

      {note && <div role="status" className={`mx-4 lg:mx-0 mt-2 rounded-2xl px-4 py-2.5 text-[14px] lg:text-[15px] animate-fade ${noteBad ? "bg-sellbg text-sell" : "bg-buybg/70 text-buy"}`}>{note}</div>}

      {fnoError && <div role="alert" className="mx-4 lg:mx-0 mt-2 text-[13px] lg:text-[14px] text-down">{fnoError}</div>}

      <div className="lg:grid lg:grid-cols-[1fr_360px] lg:gap-5 lg:items-start lg:mt-3">
        <div className="min-w-0">
          {tab === "fundamentals" ? (
            <EmptyState art={<ChartArt />} title="Fundamentals" text="Coming soon on this page." />
          ) : (<>
          <div className="pt-1 lg:pt-0 lg:card lg:p-4">
            {chartSymbol ? <ChartView key={chartSymbol + seg} symbol={chartSymbol} exchange={chartExchange} height={chartH} lines={lines} onLineDrag={onLineDrag}
                                      plusActions={plusActions} />
              : !fnoError && <div className="skeleton mx-4 lg:mx-0" style={{ height: chartH }} />}
          </div>

          {/* future / option chain: the underlying stock or index, tap to go back to it */}
          {subView && (
            <button onClick={() => nav(stockUrl)} className="row-hl w-full flex items-center gap-3 px-4 lg:px-0 py-4 mb-4 border-y border-line text-left active:bg-soft">
              <span className="text-[16px] lg:text-[18px] font-medium flex-1 truncate">{isIndexU ? displayName(symbol) : symbol}</span>
              <span className="text-[16px] lg:text-[17px] tabular-nums">{isStock ? (liveQuote?.ltp != null ? price(liveQuote.ltp) : "—") : fnoSpot != null ? price(fnoSpot) : "—"}</span>
              {isStock && liveQuote && <span className={`text-[15px] lg:text-[16px] tabular-nums ${pnlClass(liveQuote.change ?? 0)}`}>{changeText(liveQuote.change, liveQuote.pct)}</span>}
              <ChevronRight size={20} className="text-muted shrink-0" />
            </button>
          )}

          {/* Stock Scalper · Futures · Option Chain · Options Scalper */}
          <div className="border-t border-line lg:border-0 pt-4 lg:pt-5">
            <ToolTiles tiles={tiles} />
          </div>

          {snapSym && (
            <div className="border-t-2 border-[#e8e8e8] dark:border-[#2e2e2e]">
              {!snap?.is_index && !isIndexU && <MarketDepth snap={snap} />}
              <div className={!isIndexU ? "border-t border-line mt-4" : ""}>
                <LiveSnapshot snap={snap} ltp={headPrice != null ? Number(headPrice) : null} />
              </div>
            </div>
          )}

          {isStock && seg === "equity" && (
            <div className="border-t border-line"><SimilarStocks symbol={symbol} /></div>
          )}

          <div className="px-4 lg:px-0 pt-2"><StrategyContext ctx={ctx} /></div>
          </>)}
        </div>

        {/* desktop order panel */}
        <div className="hidden lg:block lg:sticky lg:top-[96px]">
          {contract ? panel(pre?.side ?? "BUY", false) : <div className="card p-6 text-[14px] lg:text-[15px] text-muted">{seg === "options" ? "Pick a call or put from the option chain to place an order." : NO_FNO_INDEX[symbol ?? ""] ? `${displayName(symbol)} futures and options are not available here.` : "An index is traded through its futures and options: choose one below the chart."}</div>}
        </div>
      </div>

      {/* phone: Buy / Sell bar */}
      <div className="lg:hidden fixed inset-x-0 bottom-0 z-30 bg-panel border-t border-line px-4 pt-3 pb-[calc(12px+env(safe-area-inset-bottom))] grid grid-cols-2 gap-3">
        {contract ? (
          <>
            <button className="btn h-12 text-[16.5px] text-white bg-buy" onClick={() => { setPre(null); setSheet("BUY"); }}>Buy</button>
            <button className="btn h-12 text-[16.5px] text-white bg-sell" onClick={() => { setPre(null); setSheet("SELL"); }}>Sell</button>
          </>
        ) : isIndexU && seg !== "options" && fno && fno.option_expiries.length ? (
          // an index is not traded itself: its page leads into the Options Scalper (like the SAHI app's index page)
          <button className="col-span-2 btn h-12 text-[16.5px] text-onink bg-ink flex items-center justify-center gap-2.5"
                  onClick={() => nav(`/scalper?symbol=${encodeURIComponent(fno.underlying)}`)}>
            <span className="h-7 w-7 rounded-lg bg-[#7a1149] grid place-items-center"><Zap size={16} strokeWidth={2.2} color="#fff" /></span>Enter Options Scalper
          </button>
        ) : <div className="col-span-2 text-center text-[14px] lg:text-[15px] text-muted py-3">{seg === "options" ? "Pick a strike from the option chain" : NO_FNO_INDEX[symbol ?? ""] ? `${displayName(symbol)} F&O is not available here` : "Choose a future or option below"}</div>}
      </div>
      {fno && (
        <FuturesSheet open={futuresOpen} onClose={() => setFuturesOpen(false)} underlying={isCommodity ? displayName(fno.underlying) : fno.underlying} futures={fno.futures}
                      spot={isCommodity ? null : isStock && liveQuote?.ltp ? Number(liveQuote.ltp) : fnoSpot}
                      onPick={(f) => { setFuturesOpen(false); window.scrollTo({ top: 0, behavior: "smooth" }); openFuture(f); }} />
      )}
      {orderSheet}
      {/* the Options analytics tab opens the analytics sheet of the nearest expiry */}
      {fno && fno.option_expiries.length > 0 && (
        <OptionsAnalyticsSheet open={tab === "analytics"} onClose={() => setTab("chart")} underlying={fno.underlying} expiry={fno.option_expiries[0]} />
      )}
    </div>
  );
}
