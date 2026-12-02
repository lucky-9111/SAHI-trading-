import {
  CandlestickSeries, ColorType, createChart, HistogramSeries, LineSeries,
  type IChartApi, type IPriceLine, type ISeriesApi, type LogicalRange, type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useRef, useState } from "react";
import { bollinger, rsi } from "../utils/indicators";

export interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }

/** Simple moving average of closes (display indicator computed from real candles). */
export function sma(candles: Candle[], period: number): { time: UTCTimestamp; value: number }[] {
  const out: { time: UTCTimestamp; value: number }[] = [];
  let sum = 0;
  candles.forEach((c, i) => {
    sum += c.close;
    if (i >= period) sum -= candles[i - period].close;
    if (i >= period - 1) out.push({ time: c.time as UTCTimestamp, value: sum / period });
  });
  return out;
}

/** A level the user can drag (stop loss / target of an open position). The label shows the P&L if price reaches it. */
export interface DragInfo { id: string; label: string; side: string; qty: number; entry: number }
export interface PriceLine { price: number; color: string; title: string; dashed?: boolean; drag?: DragInfo }

const IST_SHIFT = 19800; // candle times are IST wall-clock treated as UTC
const HIT_PX = 8;        // how close (in px) the pointer must be to grab a line
const TICK = 0.05;       // NSE tick size

const money = (n: number) =>
  `${n < 0 ? "-" : "+"}₹${new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(n))}`;
const pnlAt = (d: DragInfo, price: number) => (d.side === "BUY" ? price - d.entry : d.entry - price) * d.qty;
const dragTitle = (d: DragInfo, price: number) => `${d.label} ${price.toFixed(2)} · ${money(pnlAt(d, price))}`;

export default function CandleChart({ candles, ma, height = 520, lines = [], showBB = false, showRSI = false, live = null, tfSeconds, onLineDrag }: {
  candles: Candle[]; ma: { period: number; color: string }[]; height?: number; lines?: PriceLine[];
  showBB?: boolean; showRSI?: boolean;
  /** latest pushed price: moves the last candle (or opens the next one on an intraday timeframe) */
  live?: number | null; tfSeconds?: number;
  /** a draggable line was dropped at a new price; resolve false to snap it back */
  onLineDrag?: (id: string, price: number) => Promise<boolean>;
}) {
  const el = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lastRef = useRef<Candle | null>(null);
  // The user's zoom/scroll survives rebuilds (indicator toggles). Only new candles (symbol/timeframe) re-fit the view.
  const viewRef = useRef<{ candles: Candle[]; range: LogicalRange | null } | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const linesRef = useRef(lines);
  linesRef.current = lines;
  // Parents often pass a new array with the same levels (e.g. positions polled every 10 s): compare by value.
  const linesKey = JSON.stringify(lines);

  // Line labels sit at the LEFT edge (HTML overlay), so they never cover today's candles next to the price axis.
  const labelBoxRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement[]>([]);

  const applyLines = (series: ISeriesApi<"Candlestick">, list: PriceLine[]) => {
    priceLinesRef.current.forEach((pl) => series.removePriceLine(pl));
    // Your own entry / stop-loss / target levels (with the strategy name on the entry line); the axis keeps only the price
    priceLinesRef.current = list.map((l) => series.createPriceLine({
      price: l.price, color: l.color, lineWidth: l.drag ? 2 : 1, lineStyle: l.dashed ? 2 : 0, axisLabelVisible: true, title: "",
    }));
    const box = labelBoxRef.current;
    if (!box) return;
    box.replaceChildren();
    labelsRef.current = list.map((l) => {
      const d = document.createElement("div");
      d.textContent = l.drag ? dragTitle(l.drag, l.price) : l.title;
      d.style.cssText = `position:absolute;left:8px;top:0;transform:translateY(-50%);display:none;white-space:nowrap;`
        + `padding:1px 6px;border-radius:4px;font-size:11.5px;line-height:17px;color:#fff;background:${l.color};`;
      box.appendChild(d);
      return d;
    });
  };

  // keep the labels on their lines through zoom, scroll, autoscale and drags
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const s = seriesRef.current, h = el.current?.clientHeight ?? 0;
      labelsRef.current.forEach((d, i) => {
        const pl = priceLinesRef.current[i];
        const y = s && pl ? s.priceToCoordinate(pl.options().price) : null;
        const show = y != null && y > 8 && y < h - 30;
        d.style.display = show ? "block" : "none";
        if (show) d.style.top = `${y}px`;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  const draggingRef = useRef(false);
  const [ohlc, setOhlc] = useState<{ bar: Candle; prevClose: number | null } | null>(null);
  const hoverRef = useRef(false);
  const showRef = useRef<((bar: Candle | null) => void) | null>(null);
  const onDragRef = useRef(onLineDrag);
  onDragRef.current = onLineDrag;

  // Drag a stop-loss / target line up or down; on release it is saved at that price.
  useEffect(() => {
    const box = el.current;
    if (!box) return;
    let drag: { idx: number; info: DragInfo; price: number } | null = null;
    const setDrag = (d: typeof drag) => { drag = d; draggingRef.current = !!d; };

    const hit = (y: number) => {
      const s = seriesRef.current;
      if (!s) return -1;
      let best = -1, bestD = HIT_PX;
      linesRef.current.forEach((l, i) => {
        if (!l.drag) return;
        const c = s.priceToCoordinate(l.price);
        if (c != null && Math.abs(c - y) <= bestD) { best = i; bestD = Math.abs(c - y); }
      });
      return best;
    };
    const localY = (e: PointerEvent) => e.clientY - box.getBoundingClientRect().top;
    const lock = (on: boolean) => chartRef.current?.applyOptions({ handleScroll: !on, handleScale: !on });
    const block = (e: Event) => { if (drag) { e.stopPropagation(); if (e.cancelable) e.preventDefault(); } };

    const down = (e: PointerEvent) => {
      const i = hit(localY(e));
      if (i < 0) return;
      const l = linesRef.current[i];
      setDrag({ idx: i, info: l.drag!, price: l.price });
      lock(true);
      box.setPointerCapture(e.pointerId);
      e.stopPropagation(); e.preventDefault();
    };
    const move = (e: PointerEvent) => {
      const s = seriesRef.current;
      if (!drag) { box.style.cursor = hit(localY(e)) >= 0 ? "ns-resize" : ""; return; }
      e.stopPropagation(); e.preventDefault();
      const raw = s?.coordinateToPrice(localY(e));
      if (raw == null || raw <= 0) return;
      const p = Math.round(raw / TICK) * TICK;
      drag.price = p;
      priceLinesRef.current[drag.idx]?.applyOptions({ price: p });
      const lbl = labelsRef.current[drag.idx];
      if (lbl) lbl.textContent = dragTitle(drag.info, p);
    };
    const up = async (e: PointerEvent) => {
      if (!drag) return;
      const d = drag;
      setDrag(null);
      lock(false);
      if (box.hasPointerCapture(e.pointerId)) box.releasePointerCapture(e.pointerId);
      e.stopPropagation();
      const orig = linesRef.current[d.idx]?.price;
      if (orig == null || Math.abs(orig - d.price) < TICK / 2) return;
      const ok = onDragRef.current ? await onDragRef.current(d.info.id, Number(d.price.toFixed(2))) : false;
      if (!ok && seriesRef.current) applyLines(seriesRef.current, linesRef.current);   // snap back
    };

    box.addEventListener("pointerdown", down, true);
    box.addEventListener("pointermove", move, true);
    box.addEventListener("pointerup", up, true);
    box.addEventListener("pointercancel", up, true);
    // keep the chart itself from panning while a line is held
    (["mousedown", "mousemove", "touchstart", "touchmove"] as const).forEach((t) => box.addEventListener(t, block, { capture: true, passive: false }));
    return () => {
      box.removeEventListener("pointerdown", down, true);
      box.removeEventListener("pointermove", move, true);
      box.removeEventListener("pointerup", up, true);
      box.removeEventListener("pointercancel", up, true);
      (["mousedown", "mousemove", "touchstart", "touchmove"] as const).forEach((t) => box.removeEventListener(t, block, { capture: true }));
    };
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!el.current) return;
    const chart = createChart(el.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "#ffffff" }, textColor: "#6b7280" },
      grid: { vertLines: { color: "#f1f3f5" }, horzLines: { color: "#f1f3f5" } },
      rightPriceScale: { borderColor: "#e6e8eb" },
      timeScale: { borderColor: "#e6e8eb", timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    });
    chartRef.current = chart;

    const series = chart.addSeries(CandlestickSeries, {
      upColor: "#0b9d6c", downColor: "#d93636", borderUpColor: "#0b9d6c", borderDownColor: "#d93636",
      wickUpColor: "#0b9d6c", wickDownColor: "#d93636",
    });
    series.setData(candles.map((c) => ({ ...c, time: c.time as UTCTimestamp })));
    seriesRef.current = series;
    lastRef.current = candles.length ? { ...candles[candles.length - 1] } : null;
    priceLinesRef.current = [];
    applyLines(series, linesRef.current);

    const vol = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "vol" });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    vol.setData(candles.map((c) => ({
      time: c.time as UTCTimestamp, value: c.volume, color: c.close >= c.open ? "#0b9d6c55" : "#d9363655",
    })));

    // OHLC row: the candle under the crosshair, otherwise the latest (live) candle
    const index = new Map(candles.map((c, i) => [c.time, i]));
    const show = (bar: Candle | null) => {
      if (!bar) { setOhlc(null); return; }
      const i = index.get(bar.time);
      const prevC = i != null ? candles[i - 1] : candles.at(-1);
      setOhlc({ bar, prevClose: prevC && prevC.time !== bar.time ? prevC.close : null });
    };
    hoverRef.current = false;
    show(lastRef.current);
    showRef.current = show;
    chart.subscribeCrosshairMove((param) => {
      const t = param.time as number | undefined;
      const i = t != null ? index.get(t) : undefined;
      const last = lastRef.current;
      if (t != null && last && t === last.time) { hoverRef.current = true; show(last); }
      else if (i != null) { hoverRef.current = true; show(candles[i]); }
      else { hoverRef.current = false; show(lastRef.current); }
    });

    // MA values on the price axis ("MA20 1926.30"), e.g. to place a stop loss under the 20 MA
    ma.forEach(({ period, color }) => {
      chart.addSeries(LineSeries, { color, lineWidth: 1, priceLineVisible: false, lastValueVisible: true, title: `MA${period}` })
        .setData(sma(candles, period));
    });
    if (showBB) {
      const bb = bollinger(candles.map((c) => c.close));
      (["upper", "mid", "lower"] as const).forEach((k) => {
        const data = candles.flatMap((c, i) => (bb[i] ? [{ time: c.time as UTCTimestamp, value: bb[i]![k] }] : []));
        chart.addSeries(LineSeries, { color: k === "mid" ? "#94a3b8" : "#06b6d4", lineWidth: 1, lineStyle: k === "mid" ? 2 : 0,
          priceLineVisible: false, lastValueVisible: false }).setData(data);
      });
    }
    if (showRSI) {
      const r = rsi(candles.map((c) => c.close));
      const pane = chart.addSeries(LineSeries, { color: "#8b5cf6", lineWidth: 1, priceLineVisible: false, title: "RSI 14" }, 1);
      pane.setData(candles.flatMap((c, i) => (r[i] != null ? [{ time: c.time as UTCTimestamp, value: r[i]! }] : [])));
      // reference levels: 60 = bullish zone, 50 = midline, 40 = bearish zone
      [{ price: 60, color: "#0b9d6c" }, { price: 50, color: "#94a3b8" }, { price: 40, color: "#d93636" }].forEach((l) =>
        pane.createPriceLine({ price: l.price, color: l.color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "" }));
    }
    const prev = viewRef.current;
    if (prev && prev.candles === candles && prev.range) chart.timeScale().setVisibleLogicalRange(prev.range);
    else chart.timeScale().fitContent();
    return () => {
      viewRef.current = { candles, range: chart.timeScale().getVisibleLogicalRange() };
      chart.remove(); chartRef.current = null; seriesRef.current = null; priceLinesRef.current = [];
    };
  }, [candles, ma, showBB, showRSI]);  // eslint-disable-line react-hooks/exhaustive-deps

  // entry / SL / target lines change in place: no rebuild, zoom untouched
  useEffect(() => {
    if (seriesRef.current && !draggingRef.current) applyLines(seriesRef.current, linesRef.current);
  }, [linesKey]);  // eslint-disable-line react-hooks/exhaustive-deps

  // live price: update the last candle in place; on intraday timeframes open the next candle when its time has come (keeps the broker's alignment)
  useEffect(() => {
    const s = seriesRef.current, last = lastRef.current;
    if (!s || !last || live == null) return;
    const nowIst = Math.floor(Date.now() / 1000) + IST_SHIFT;
    let bar: Candle;
    if (tfSeconds && nowIst >= last.time + tfSeconds) {
      const k = Math.floor((nowIst - last.time) / tfSeconds);
      bar = { time: last.time + k * tfSeconds, open: live, high: live, low: live, close: live, volume: 0 };
    } else {
      bar = { ...last, high: Math.max(last.high, live), low: Math.min(last.low, live), close: live };
    }
    lastRef.current = bar;
    if (!hoverRef.current) showRef.current?.(bar);
    s.update({ time: bar.time as UTCTimestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
  }, [live, tfSeconds]);

  const b = ohlc?.bar;
  const up = b ? b.close >= b.open : true;
  const chg = b && ohlc?.prevClose ? b.close - ohlc.prevClose : null;
  const f = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (
    <div className="w-full">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-4 lg:px-1 pb-1.5 text-[12px] lg:text-[13px] tabular-nums min-h-[20px]">
        {b && <>
          {([["O", b.open], ["H", b.high], ["L", b.low], ["C", b.close]] as const).map(([k, v]) => (
            <span key={k}><span className="text-muted">{k}</span> <span className={up ? "text-up" : "text-down"}>{f(v)}</span></span>
          ))}
          {chg != null && <span className={chg >= 0 ? "text-up" : "text-down"}>{chg >= 0 ? "+" : ""}{f(chg)} ({chg >= 0 ? "+" : ""}{((chg / ohlc!.prevClose!) * 100).toFixed(2)}%)</span>}
          {b.volume > 0 && <span><span className="text-muted">Vol</span> {b.volume.toLocaleString("en-IN")}</span>}
        </>}
      </div>
      <div className="relative w-full" style={{ height }}>
        <div ref={el} className="w-full h-full" />
        <div ref={labelBoxRef} className="absolute inset-0 pointer-events-none overflow-hidden z-[3]" />
      </div>
    </div>
  );
}
