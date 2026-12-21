import { ColorType, createChart, LineSeries, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { useEffect, useRef, useState } from "react";
import { useIsDark } from "../theme";
import { rsi, rsiDivergences } from "../utils/indicators";
import type { Candle } from "./CandleChart";
import { AXIS_WIDTH, nextBar, putBar, type ChartSync } from "./chartUtils";

const LINE = "#2962ff";
const PERIOD = 14;

/** "RSI Divergence Indicator (14)" in its own pane under the chart: RSI line, 70 / 50 / 30 dotted levels with the 30-70 band shaded,
 *  and green (bullish) / red (bearish) lines joining the RSI pivots of a regular divergence. Scrolls and zooms with the price chart. */
export default function RsiPane({ candles, live, tfSeconds, sync, height = 112 }: {
  candles: Candle[]; live: number | null; tfSeconds?: number; sync?: ChartSync; height?: number;
}) {
  const el = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const barsRef = useRef<Candle[]>([]);
  const bandRef = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState<number | null>(null);
  const dark = useIsDark();

  useEffect(() => {
    if (!el.current) return;
    const chart = createChart(el.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: dark ? "#a3a3a3" : "#333333", fontSize: 11.5,
                fontFamily: "Figtree, Inter, system-ui, sans-serif" },
      grid: { vertLines: { visible: false }, horzLines: { visible: false } },
      rightPriceScale: { borderColor: dark ? "#2e2e2e" : "#e6e8eb", minimumWidth: AXIS_WIDTH, scaleMargins: { top: 0.08, bottom: 0.08 } },
      timeScale: { visible: false, rightOffset: 4 },
      crosshair: { mode: 0, horzLine: { visible: false, labelVisible: false } },
      handleScale: { axisPressedMouseMove: { price: false, time: true } },
    });
    chartRef.current = chart;
    barsRef.current = candles.map((c) => ({ ...c }));
    const r = rsi(candles.map((c) => c.close), PERIOD);
    // whitespace for the first bars keeps the bar indexes equal to the price chart's, so both scroll together
    const series = chart.addSeries(LineSeries, {
      color: LINE, lineWidth: 2, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false,
      // keep the 40-60 zone in view with a little room; a stronger reading widens the scale
      autoscaleInfoProvider: (base: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
        const r = base()?.priceRange;
        return { priceRange: { minValue: Math.min(34, r?.minValue ?? 34), maxValue: Math.max(66, r?.maxValue ?? 66) } };
      },
    });
    series.setData(candles.map((c, i) => (r[i] != null ? { time: c.time as UTCTimestamp, value: r[i]! } : { time: c.time as UTCTimestamp })));
    // 60 = strong, 40 = weak (the levels read by); 50 a faint midline
    series.createPriceLine({ price: 50, color: dark ? "#3f444b" : "#c5cad1", lineWidth: 1, lineStyle: 1, axisLabelVisible: false, title: "" });
    [60, 40].forEach((p) => series.createPriceLine({ price: p, color: dark ? "#6b7178" : "#7a8088", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "" }));
    seriesRef.current = series;
    setValue(r.at(-1) ?? null);

    rsiDivergences(candles.map((c) => c.low), candles.map((c) => c.high), r).forEach((d) => {
      chart.addSeries(LineSeries, {
        color: d.kind === "bull" ? "#22a447" : "#e53935", lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
      }).setData([
        { time: candles[d.from].time as UTCTimestamp, value: d.fromValue },
        { time: candles[d.to].time as UTCTimestamp, value: d.toValue },
      ]);
    });
    const unSync = sync?.add(chart);
    return () => { unSync?.(); chart.remove(); chartRef.current = null; seriesRef.current = null; };
  }, [candles, dark]);  // eslint-disable-line react-hooks/exhaustive-deps

  // the light blue 40-60 band follows the pane's scale
  useEffect(() => {
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const s = seriesRef.current, c = chartRef.current, band = bandRef.current;
      if (!s || !c || !band) return;
      const top = s.priceToCoordinate(60), bot = s.priceToCoordinate(40);
      if (top == null || bot == null) return;
      band.style.top = `${top}px`; band.style.height = `${bot - top}px`; band.style.width = `${Math.max(0, (el.current?.clientWidth ?? 0) - c.priceScale("right").width())}px`;  // the time axis is hidden, so measure the pane
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);

  // live price: recompute the RSI of the last bar
  useEffect(() => {
    const s = seriesRef.current, bars = barsRef.current;
    if (!s || !bars.length || live == null) return;
    putBar(bars, nextBar(bars[bars.length - 1], live, tfSeconds));
    const r = rsi(bars.map((b) => b.close), PERIOD);
    const v = r.at(-1);
    if (v == null) return;
    s.update({ time: bars[bars.length - 1].time as UTCTimestamp, value: v });
    setValue(v);
  }, [live, tfSeconds]);

  return (
    <div className="relative w-full bg-panel" style={{ height }}>
      <div ref={bandRef} data-rsi-band className="absolute left-0 top-0 pointer-events-none" style={{ background: "rgba(33,150,243,0.11)" }} />
      <div ref={el} className="relative w-full h-full" />
      <div className="absolute left-2 top-1 pointer-events-none text-[12px] lg:text-[13px] text-[#555] dark:text-[#a3a3a3] z-[3]">
        RSI ({PERIOD}): <span style={{ color: LINE }}>{value != null ? value.toFixed(2) : "—"}</span>
        {value != null && value >= 60 && <span className="ml-1.5 text-up">strong</span>}
        {value != null && value <= 40 && <span className="ml-1.5 text-down">weak</span>}
      </div>
    </div>
  );
}
