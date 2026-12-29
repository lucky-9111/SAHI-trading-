import {
  CandlestickSeries, ColorType, createChart, HistogramSeries, LineSeries,
  type AutoscaleInfo, type IChartApi, type IPriceLine, type ISeriesApi, type LogicalRange, type Time, type UTCTimestamp,
} from "lightweight-charts";
import { Maximize, Minimize, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useIsDark } from "../theme";
import { bollinger } from "../utils/indicators";
import { AXIS_WIDTH, countdown, crosshairTime, firstIndexForDays, IST_SHIFT, nextBar, putBar, sameDay, tickMark, type ChartSync } from "./chartUtils";

export interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }

/** The chart never opens on fewer candles than this, whatever the Range and interval. */
export const MIN_VISIBLE_BARS = 60;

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

/** Lines the user drew on the chart (Drawing button). Times are bar times of this timeframe. */
export type Drawing =
  | { kind: "hline"; price: number }
  | { kind: "trend"; a: { time: number; price: number }; b: { time: number; price: number } };
export type DrawMode = "hline" | "trend" | "order" | null;

const HIT_PX = 8;        // how close (in px) the pointer must be to grab a line
const TICK = 0.05;       // NSE tick size
const UP = "#0b9d6c", DOWN = "#d93636";
const MAX_SEPARATORS = 12;

const money = (n: number) =>
  `${n < 0 ? "-" : "+"}₹${new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(n))}`;
const pnlAt = (d: DragInfo, price: number) => (d.side === "BUY" ? price - d.entry : d.entry - price) * d.qty;
const dragTitle = (d: DragInfo, price: number) => `${d.label} ${price.toFixed(2)} · ${money(pnlAt(d, price))}`;
const f2 = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function CandleChart({
  candles, ma, height = 520, lines = [], showBB = false, live = null, tfSeconds, onLineDrag,
  type = "candles", showVolume = true, grid = false, rangeDays = null, sync,
  drawMode = null, drawings = [], onDraw, onDrawingMove, onPricePick, fullscreen = false, onFullscreen, crosshairAt, onCrosshair, topMargin = 0.1, onPlus,
}: {
  candles: Candle[]; ma: { period: number; color: string }[]; height?: number; lines?: PriceLine[]; showBB?: boolean;
  /** latest pushed price: moves the last candle (or opens the next one on an intraday timeframe) */
  live?: number | null; tfSeconds?: number;
  /** a draggable line was dropped at a new price; resolve false to snap it back */
  onLineDrag?: (id: string, price: number) => Promise<boolean>;
  type?: "candles" | "line"; showVolume?: boolean; grid?: boolean;
  /** show only the last N calendar days (Range); null = every loaded bar */
  rangeDays?: number | null;
  /** keeps the RSI pane under the chart scrolled together with it */
  sync?: ChartSync;
  drawMode?: DrawMode; drawings?: Drawing[]; onDraw?: (d: Drawing) => void;
  /** a drawn horizontal line (index into drawings) was dragged to a new price */
  onDrawingMove?: (index: number, price: number) => void;
  /** in "order" draw mode, a tap on the chart reports the price there (for a from-chart order / alert) */
  onPricePick?: (price: number) => void;
  fullscreen?: boolean; onFullscreen?: () => void;
  /** crosshair sync between charts: show the crosshair at this bar time (null hides it) / report where the user points */
  crosshairAt?: number | null; onCrosshair?: (time: number | null) => void;
  /** empty share of the height above the highest bar (room for a pill over the chart) */
  topMargin?: number;
  /** a (+) follows the crosshair next to the price axis (as in the SAHI app); a tap reports the price there */
  onPlus?: (price: number) => void;
}) {
  const onCrossRef = useRef(onCrosshair);
  onCrossRef.current = onCrosshair;
  const el = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | ISeriesApi<"Line"> | null>(null);
  const barsRef = useRef<Candle[]>([]);   // the loaded candles plus the live updates
  const dark = useIsDark();
  // The user's zoom/scroll survives rebuilds (indicator toggles). Only new candles (symbol/timeframe) re-fit the view.
  const viewRef = useRef<{ candles: Candle[]; range: LogicalRange | null } | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const linesRef = useRef(lines);
  linesRef.current = lines;
  const linesKey = JSON.stringify(lines);
  const tfRef = useRef(tfSeconds);
  tfRef.current = tfSeconds;
  const drawingsRef = useRef(drawings);
  drawingsRef.current = drawings;
  const drawModeRef = useRef(drawMode);
  drawModeRef.current = drawMode;
  const onDrawRef = useRef(onDraw);
  const onDrawingMoveRef = useRef(onDrawingMove);
  onDrawingMoveRef.current = onDrawingMove;
  const levelDragRef = useRef<{ idx: number; price: number } | null>(null);   // a drawn level being dragged
  onDrawRef.current = onDraw;
  const onPricePickRef = useRef(onPricePick);
  onPricePickRef.current = onPricePick;
  const [plus, setPlus] = useState<{ y: number; price: number } | null>(null);   // where the crosshair's (+) sits
  const pendingRef = useRef<{ time: number; price: number } | null>(null);   // first point of a trend line
  if (drawMode !== "trend") pendingRef.current = null;

  // overlay elements, moved every frame (no React re-render)
  const labelBoxRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement[]>([]);
  const sepBoxRef = useRef<HTMLDivElement>(null);
  const lastRef = useRef<HTMLDivElement>(null);
  const lastLineRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const applyLines = (series: ISeriesApi<"Candlestick"> | ISeriesApi<"Line">, list: PriceLine[]) => {
    priceLinesRef.current.forEach((pl) => series.removePriceLine(pl));
    // Your own entry / stop-loss / target levels; the axis keeps only the price, the label sits at the left edge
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
        + `padding:0 4px;border-radius:3px;font-size:9.5px;line-height:13px;color:#fff;background:${l.color};opacity:0.85;`;
      box.appendChild(d);
      return d;
    });
  };

  // every frame: keep the overlays on their bars / prices through zoom, scroll, autoscale, drags and live ticks
  useEffect(() => {
    let raf = 0;
    const seps: HTMLDivElement[] = [];
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const chart = chartRef.current, s = seriesRef.current, bars = barsRef.current, h = el.current?.clientHeight ?? 0;
      if (!chart || !s || !bars.length) return;
      const ts = chart.timeScale();
      const plotW = ts.width(), plotH = h - ts.height();

      // position labels at the left edge
      labelsRef.current.forEach((d, i) => {
        const pl = priceLinesRef.current[i];
        const y = pl ? s.priceToCoordinate(pl.options().price) : null;
        const show = y != null && y > 8 && y < plotH - 8;
        d.style.display = show ? "block" : "none";
        if (show) d.style.top = `${y}px`;
      });

      const r = ts.getVisibleLogicalRange();
      const from = r ? Math.max(0, Math.ceil(r.from)) : 0, to = r ? Math.min(bars.length - 1, Math.floor(r.to)) : bars.length - 1;

      // dotted line where a new day starts (intraday timeframes)
      const box = sepBoxRef.current;
      if (box) {
        let n = 0;
        if (tfRef.current) {
          const half = (ts.options().barSpacing ?? 6) / 2;
          for (let i = Math.max(1, from); i <= to && n < MAX_SEPARATORS; i++) {
            if (sameDay(bars[i].time, bars[i - 1].time)) continue;
            const x = ts.logicalToCoordinate(i as never);
            if (x == null) continue;
            let d = seps[n];
            if (!d) {
              d = document.createElement("div");
              d.style.cssText = "position:absolute;top:0;width:0;border-left:1.5px dotted #555;";
              box.appendChild(d); seps.push(d);
            }
            d.style.left = `${x - half}px`; d.style.height = `${plotH}px`; d.style.display = "block";
            n++;
          }
        }
        for (let k = n; k < seps.length; k++) seps[k].style.display = "none";
      }

      // last price on the axis with the time left in the candle, and a short dashed line from the last bar
      const lastBox = lastRef.current, lastLine = lastLineRef.current;
      if (lastBox && lastLine) {
        const b = bars[bars.length - 1], prev = bars[bars.length - 2];
        const y = s.priceToCoordinate(b.close);
        const color = (prev ? b.close >= prev.close : b.close >= b.open) ? UP : DOWN;
        if (y == null || y < 0 || y > plotH) { lastBox.style.display = "none"; lastLine.style.display = "none"; }
        else {
          const tf = tfRef.current;
          const left = tf ? b.time + tf - (Math.floor(Date.now() / 1000) + IST_SHIFT) : -1;
          const timer = lastBox.lastChild as HTMLElement;
          (lastBox.firstChild as HTMLElement).textContent = f2(b.close);
          timer.textContent = left > 0 && left <= tf! ? countdown(left) : "";
          timer.style.display = timer.textContent ? "block" : "none";
          lastBox.style.display = "block"; lastBox.style.top = `${y}px`; lastBox.style.background = color;
          const x = ts.logicalToCoordinate((bars.length - 1) as never);
          if (x != null && x < plotW) {
            lastLine.style.display = "block"; lastLine.style.top = `${y}px`;
            lastLine.style.left = `${x + 6}px`; lastLine.style.width = `${Math.max(0, plotW - x - 6)}px`;
            lastLine.style.borderColor = color;
          } else lastLine.style.display = "none";
        }
      }

      // the user's drawings
      const svg = svgRef.current;
      if (svg) {
        const parts: string[] = [];
        const xOf = (t: number) => ts.timeToCoordinate(t as UTCTimestamp);
        const ld = levelDragRef.current;
        let above = 0, below = 0;
        drawingsRef.current.forEach((d, i) => {
          if (d.kind === "hline") {
            const price = ld && ld.idx === i ? ld.price : d.price;
            const y = s.priceToCoordinate(price);
            if (y == null) return;
            if (y < 0 || y > plotH) {
              // off the visible price range (e.g. a 15m level on a 3m chart): pin its price to the edge so it is not lost
              const top = y < 0, n = top ? above++ : below++;
              const ty = top ? 14 + n * 14 : plotH - 6 - n * 14;
              parts.push(`<text x="6" y="${ty}" font-size="11" fill="#2962ff">${top ? "▲" : "▼"} ${f2(price)}</text>`);
              return;
            }
            parts.push(`<line x1="0" x2="${plotW}" y1="${y}" y2="${y}" stroke="#2962ff" stroke-width="${ld && ld.idx === i ? 2.5 : 1.5}"/>`
              + `<text x="6" y="${y - 4}" font-size="11" fill="#2962ff">${f2(price)}</text>`);
          } else {
            const x1 = xOf(d.a.time), x2 = xOf(d.b.time), y1 = s.priceToCoordinate(d.a.price), y2 = s.priceToCoordinate(d.b.price);
            if (x1 == null || x2 == null || y1 == null || y2 == null) return;
            parts.push(`<line x1="${x1}" x2="${x2}" y1="${y1}" y2="${y2}" stroke="#2962ff" stroke-width="1.5"/>`
              + `<circle cx="${x1}" cy="${y1}" r="3" fill="#2962ff"/><circle cx="${x2}" cy="${y2}" r="3" fill="#2962ff"/>`);
          }
        });
        const p = pendingRef.current;
        if (p) {
          const x = xOf(p.time), y = s.priceToCoordinate(p.price);
          if (x != null && y != null) parts.push(`<circle cx="${x}" cy="${y}" r="4" fill="#2962ff"/>`);
        }
        const html = parts.join("");
        if (svg.innerHTML !== html) svg.innerHTML = html;
        svg.setAttribute("width", String(plotW)); svg.setAttribute("height", String(Math.max(0, plotH)));
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);

  const draggingRef = useRef(false);
  const [ohlc, setOhlc] = useState<{ bar: Candle; prevClose: number | null } | null>(null);
  const hoverRef = useRef(false);
  const onDragRef = useRef(onLineDrag);
  onDragRef.current = onLineDrag;

  // Drag a stop-loss / target line up or down; on release it is saved at that price.
  useEffect(() => {
    const box = el.current;
    if (!box) return;
    let drag: { idx: number; info: DragInfo; price: number } | null = null;
    const setDrag = (d: typeof drag) => { drag = d; draggingRef.current = !!d || !!levelDragRef.current; };
    // a drawn horizontal line near y (index into drawings), or -1
    const hitLevel = (y: number) => {
      const s = seriesRef.current;
      if (!s) return -1;
      let best = -1, bestD = HIT_PX + 4;
      drawingsRef.current.forEach((d, i) => {
        if (d.kind !== "hline") return;
        const c = s.priceToCoordinate(d.price);
        if (c != null && Math.abs(c - y) <= bestD) { best = i; bestD = Math.abs(c - y); }
      });
      return best;
    };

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
    const block = (e: Event) => { if (drag || levelDragRef.current) { e.stopPropagation(); if (e.cancelable) e.preventDefault(); } };

    const down = (e: PointerEvent) => {
      if (drawModeRef.current) return;
      const i = hit(localY(e));
      if (i < 0) {
        const j = onDrawingMoveRef.current ? hitLevel(localY(e)) : -1;
        if (j < 0) return;
        levelDragRef.current = { idx: j, price: (drawingsRef.current[j] as { price: number }).price };
        draggingRef.current = true;
        lock(true);
        box.setPointerCapture(e.pointerId);
        e.stopPropagation(); e.preventDefault();
        return;
      }
      const l = linesRef.current[i];
      setDrag({ idx: i, info: l.drag!, price: l.price });
      lock(true);
      box.setPointerCapture(e.pointerId);
      e.stopPropagation(); e.preventDefault();
    };
    const move = (e: PointerEvent) => {
      const s = seriesRef.current;
      const ld = levelDragRef.current;
      if (ld) {
        e.stopPropagation(); e.preventDefault();
        const raw = s?.coordinateToPrice(localY(e));
        if (raw != null && raw > 0) ld.price = Math.round(raw / TICK) * TICK;
        return;
      }
      if (!drag) { box.style.cursor = drawModeRef.current ? "crosshair" : hit(localY(e)) >= 0 || (onDrawingMoveRef.current && hitLevel(localY(e)) >= 0) ? "ns-resize" : ""; return; }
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
      const ld = levelDragRef.current;
      if (ld) {
        levelDragRef.current = null;
        draggingRef.current = false;
        lock(false);
        if (box.hasPointerCapture(e.pointerId)) box.releasePointerCapture(e.pointerId);
        e.stopPropagation();
        const orig = (drawingsRef.current[ld.idx] as { price?: number } | undefined)?.price;
        if (orig != null && Math.abs(orig - ld.price) >= TICK / 2) onDrawingMoveRef.current?.(ld.idx, Number(ld.price.toFixed(2)));
        return;
      }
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

  const applyRange = (chart: IChartApi, days: number | null) => {
    const bars = barsRef.current;
    if (!bars.length) { chart.timeScale().fitContent(); return; }
    // the Range's bars, but never fewer than MIN_VISIBLE_BARS: a range shorter than the interval (1 month of monthly candles, 1 day
    // of daily ones) left 1-2 giant candles filling the chart. With fewer bars than that in all, the candles keep a normal width.
    const i = Math.min(days ? firstIndexForDays(bars, days) : 0, bars.length - MIN_VISIBLE_BARS);
    chart.timeScale().setVisibleLogicalRange({ from: i - 0.5, to: bars.length - 1 + 4 });
  };

  useEffect(() => {
    if (!el.current) return;
    const intraday = !!tfSeconds;
    const chart = createChart(el.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: dark ? "#171717" : "#ffffff" }, textColor: dark ? "#a3a3a3" : "#333333", fontSize: 11.5,
                fontFamily: "Figtree, Inter, system-ui, sans-serif", attributionLogo: false },
      grid: { vertLines: { color: dark ? "#232323" : "#f1f3f5", visible: grid }, horzLines: { color: dark ? "#232323" : "#f1f3f5", visible: grid } },
      rightPriceScale: { borderColor: dark ? "#2e2e2e" : "#e6e8eb", minimumWidth: AXIS_WIDTH, scaleMargins: { top: topMargin, bottom: showVolume ? 0.16 : 0.06 } },
      timeScale: { borderColor: dark ? "#2e2e2e" : "#e6e8eb", timeVisible: true, secondsVisible: false, tickMarkFormatter: tickMark, rightOffset: 4 },
      localization: { timeFormatter: (t: Time) => crosshairTime(t, intraday) },
      crosshair: { mode: 0 },
    });
    chartRef.current = chart;
    barsRef.current = candles.map((c) => ({ ...c }));

    const series = type === "line"
      ? chart.addSeries(LineSeries, { color: "#2962ff", lineWidth: 2, priceLineVisible: false, lastValueVisible: false })
      : chart.addSeries(CandlestickSeries, {
        upColor: UP, downColor: DOWN, borderUpColor: UP, borderDownColor: DOWN, wickUpColor: UP, wickDownColor: DOWN,
        priceLineVisible: false, lastValueVisible: false,
      });
    // Entry / SL / target always stay in view: the price scale stretches to include them even when you scroll back
    // to months where price was far away (otherwise the lines sit off the top or bottom of the chart).
    series.applyOptions({
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const info = base();
        // ...and so do the horizontal lines you drew (a weekly swing-low stop stays on the daily chart to trail it there)
        const levels = [...linesRef.current.map((l) => l.price),
          ...drawingsRef.current.flatMap((d) => (d.kind === "hline" ? [d.price] : []))].filter((p) => p > 0);
        if (!info?.priceRange || !levels.length) return info;
        return { ...info, priceRange: {
          minValue: Math.min(info.priceRange.minValue, ...levels),
          maxValue: Math.max(info.priceRange.maxValue, ...levels),
        } };
      },
    });
    if (type === "line") (series as ISeriesApi<"Line">).setData(candles.map((c) => ({ time: c.time as UTCTimestamp, value: c.close })));
    else (series as ISeriesApi<"Candlestick">).setData(candles.map((c) => ({ ...c, time: c.time as UTCTimestamp })));
    seriesRef.current = series;
    priceLinesRef.current = [];
    applyLines(series, linesRef.current);

    if (showVolume) {
      const vol = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "vol", lastValueVisible: false, priceLineVisible: false });
      chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
      vol.setData(candles.map((c) => ({ time: c.time as UTCTimestamp, value: c.volume, color: c.close >= c.open ? `${UP}40` : `${DOWN}40` })));
    }

    // OHLC row while the crosshair is on a bar
    const index = new Map(candles.map((c, i) => [c.time, i]));
    chart.subscribeCrosshairMove((param) => {
      const t = param.time as number | undefined;
      if (param.sourceEvent || !param.point) onCrossRef.current?.(param.point && t != null ? t : null);   // only the user's own pointer
      const bars = barsRef.current;
      const i = t != null ? index.get(t) ?? (bars.at(-1)?.time === t ? bars.length - 1 : undefined) : undefined;
      if (param.sourceEvent && param.point && seriesRef.current) {          // the (+) stays where it was when the pointer leaves for the button itself
        const pr = seriesRef.current.coordinateToPrice(param.point.y);
        if (pr != null) setPlus({ y: param.point.y, price: Number(pr.toFixed(2)) });
      }
      if (i == null || !param.point) { hoverRef.current = false; setOhlc(null); return; }
      hoverRef.current = true;
      setOhlc({ bar: bars[i], prevClose: i > 0 ? bars[i - 1].close : null });
    });

    // Drawing: tap to place a horizontal line, or two taps for a trend line
    chart.subscribeClick((param) => {
      const mode = drawModeRef.current, s = seriesRef.current;
      if (!mode || !s || !param.point) return;
      const price = s.coordinateToPrice(param.point.y);
      if (price == null) return;
      const p = Number(price.toFixed(2));
      if (mode === "order") { onPricePickRef.current?.(p); return; }
      if (mode === "hline") { onDrawRef.current?.({ kind: "hline", price: p }); return; }
      const t = param.time as number | undefined;
      if (t == null) return;
      if (!pendingRef.current) { pendingRef.current = { time: t, price: p }; return; }
      const a = pendingRef.current;
      pendingRef.current = null;
      onDrawRef.current?.({ kind: "trend", a, b: { time: t, price: p } });
    });

    // MA values on the price axis ("MA20 1926.30"), e.g. to place a stop loss under the 20 MA
    ma.forEach(({ period, color }) => {
      chart.addSeries(LineSeries, { color, lineWidth: 1, priceLineVisible: false, lastValueVisible: true, title: `MA${period}`, crosshairMarkerVisible: false })
        .setData(sma(candles, period));
    });
    if (showBB) {
      const bb = bollinger(candles.map((c) => c.close));
      (["upper", "mid", "lower"] as const).forEach((k) => {
        const data = candles.flatMap((c, i) => (bb[i] ? [{ time: c.time as UTCTimestamp, value: bb[i]![k] }] : []));
        chart.addSeries(LineSeries, { color: k === "mid" ? "#94a3b8" : "#06b6d4", lineWidth: 1, lineStyle: k === "mid" ? 2 : 0,
          priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }).setData(data);
      });
    }
    const prev = viewRef.current;
    if (prev && prev.candles === candles && prev.range) chart.timeScale().setVisibleLogicalRange(prev.range);
    else applyRange(chart, rangeDays);
    const unSync = sync?.add(chart, true);
    return () => {
      unSync?.();
      viewRef.current = { candles, range: chart.timeScale().getVisibleLogicalRange() };
      chart.remove(); chartRef.current = null; seriesRef.current = null; priceLinesRef.current = [];
    };
  }, [candles, ma, showBB, type, showVolume, dark]);  // eslint-disable-line react-hooks/exhaustive-deps

  // another chart's crosshair: put ours on the same bar time (the last bar at or before it)
  useEffect(() => {
    const chart = chartRef.current, s = seriesRef.current, bars = barsRef.current;
    if (!chart || !s || crosshairAt === undefined) return;
    if (crosshairAt == null || !bars.length) { chart.clearCrosshairPosition(); return; }
    let lo = 0, hi = bars.length - 1;
    if (crosshairAt < bars[0].time) { chart.clearCrosshairPosition(); return; }
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (bars[mid].time <= crosshairAt) lo = mid; else hi = mid - 1; }
    chart.setCrosshairPosition(bars[lo].close, bars[lo].time as UTCTimestamp, s);
  }, [crosshairAt]);

  useEffect(() => {
    chartRef.current?.applyOptions({ grid: { vertLines: { visible: grid }, horzLines: { visible: grid } } });
  }, [grid]);

  // a new Range zooms to it (not on the first build: that already did)
  const firstRange = useRef(true);
  useEffect(() => {
    if (firstRange.current) { firstRange.current = false; return; }
    if (chartRef.current) applyRange(chartRef.current, rangeDays);
  }, [rangeDays]);  // eslint-disable-line react-hooks/exhaustive-deps

  // a level added, moved or removed: rescale so it is in view
  const levelsKey = JSON.stringify(drawings.flatMap((d) => (d.kind === "hline" ? [d.price] : [])));
  useEffect(() => {
    chartRef.current?.priceScale("right").applyOptions({ autoScale: true });
  }, [levelsKey]);

  // entry / SL / target lines change in place: no rebuild, zoom untouched
  useEffect(() => {
    if (seriesRef.current && !draggingRef.current) applyLines(seriesRef.current, linesRef.current);
  }, [linesKey]);  // eslint-disable-line react-hooks/exhaustive-deps

  // live price: update the last candle in place; on intraday timeframes open the next candle when its time has come
  useEffect(() => {
    const s = seriesRef.current, bars = barsRef.current;
    if (!s || !bars.length || live == null) return;
    const bar = nextBar(bars[bars.length - 1], live, tfSeconds);
    putBar(bars, bar);
    if (type === "line") (s as ISeriesApi<"Line">).update({ time: bar.time as UTCTimestamp, value: bar.close });
    else (s as ISeriesApi<"Candlestick">).update({ time: bar.time as UTCTimestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
    if (hoverRef.current && ohlc?.bar.time === bar.time) setOhlc((o) => (o ? { ...o, bar } : o));
  }, [live, tfSeconds]);  // eslint-disable-line react-hooks/exhaustive-deps

  const b = ohlc?.bar;
  const up = b ? b.close >= b.open : true;
  const chg = b && ohlc?.prevClose ? b.close - ohlc.prevClose : null;
  return (
    <div className="relative w-full" style={{ height }} onMouseLeave={() => setPlus(null)}>
      <div ref={el} className="w-full h-full" />
      <div ref={sepBoxRef} className="absolute inset-0 pointer-events-none overflow-hidden z-[2]" />
      <svg ref={svgRef} className="absolute left-0 top-0 pointer-events-none z-[2]" />
      <div ref={labelBoxRef} className="absolute inset-0 pointer-events-none overflow-hidden z-[3]" />
      <div ref={lastLineRef} className="absolute pointer-events-none z-[2] border-t border-dashed" style={{ display: "none" }} />
      <div ref={lastRef} className="absolute right-0 pointer-events-none z-[4] -translate-y-1/2 rounded-[4px] px-1.5 py-[2px] text-white text-[11.5px] leading-[14px] tabular-nums text-left"
           style={{ display: "none", width: AXIS_WIDTH - 2 }}>
        <div /><div />
      </div>
      {/* OHLC of the bar under the crosshair */}
      {b && (
        <div className="absolute left-2 top-1 z-[5] pointer-events-none flex flex-wrap items-center gap-x-2.5 rounded-md bg-panel/85 px-1.5 py-0.5 text-[11.5px] lg:text-[12.5px] tabular-nums">
          {([["O", b.open], ["H", b.high], ["L", b.low], ["C", b.close]] as const).map(([k, v]) => (
            <span key={k}><span className="text-muted">{k}</span> <span className={up ? "text-up" : "text-down"}>{f2(v)}</span></span>
          ))}
          {chg != null && <span className={chg >= 0 ? "text-up" : "text-down"}>{chg >= 0 ? "+" : ""}{f2(chg)} ({chg >= 0 ? "+" : ""}{((chg / ohlc!.prevClose!) * 100).toFixed(2)}%)</span>}
          {b.volume > 0 && <span><span className="text-muted">Vol</span> {b.volume.toLocaleString("en-IN")}</span>}
        </div>
      )}
      {onPlus && plus && !drawMode && plus.y > 8 && plus.y < height - 30 && (
        <button type="button" aria-label={`Order or line at ${plus.price.toFixed(2)}`} onClick={() => { onPlus(plus.price); setPlus(null); }}
                className="absolute z-[6] -translate-y-1/2 grid place-items-center h-7 w-7 rounded-full bg-[#111] text-white shadow dark:bg-white dark:text-[#111]"
                style={{ top: plus.y, right: AXIS_WIDTH + 2 }}>
          <Plus size={17} strokeWidth={2.4} />
        </button>
      )}
      {onFullscreen && (
        <button aria-label={fullscreen ? "Exit full screen" : "Full screen"} onClick={onFullscreen}
                className="absolute bottom-0 right-0 z-[5] grid place-items-center text-[#333] dark:text-[#d4d4d4] bg-panel" style={{ width: AXIS_WIDTH, height: 27 }}>
          {fullscreen ? <Minimize size={19} strokeWidth={1.8} /> : <Maximize size={19} strokeWidth={1.8} />}
        </button>
      )}
    </div>
  );
}
