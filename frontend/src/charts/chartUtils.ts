import { TickMarkType, type IChartApi, type LogicalRange, type Time } from "lightweight-charts";
import type { Candle } from "./CandleChart";

export const IST_SHIFT = 19800; // candle times are IST wall-clock treated as UTC

/** The bar a pushed price produces: the last bar moved, or (intraday, once its time has come) the next bar opened. */
export function nextBar(last: Candle, live: number, tfSeconds?: number): Candle {
  const nowIst = Math.floor(Date.now() / 1000) + IST_SHIFT;
  if (tfSeconds && nowIst >= last.time + tfSeconds) {
    const k = Math.floor((nowIst - last.time) / tfSeconds);
    return { time: last.time + k * tfSeconds, open: live, high: live, low: live, close: live, volume: 0 };
  }
  return { ...last, high: Math.max(last.high, live), low: Math.min(last.low, live), close: live };
}

/** Puts a bar into the list: replaces the last one with the same time or appends a newer one. */
export function putBar(bars: Candle[], bar: Candle): void {
  if (bars.length && bars[bars.length - 1].time === bar.time) bars[bars.length - 1] = bar;
  else bars.push(bar);
}

/** Index of the first bar inside the last `days` of calendar time (the "Range" of the chart). */
export function firstIndexForDays(bars: { time: number }[], days: number): number {
  if (!bars.length) return 0;
  const from = bars[bars.length - 1].time - days * 86400;
  const i = bars.findIndex((b) => b.time > from);
  return i < 0 ? 0 : i;
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (n: number) => String(n).padStart(2, "0");

/** Axis labels: "11:15" inside a day, "3 Dec" where a new day starts, "Dec" / "2026" further out. */
export function tickMark(time: Time, type: TickMarkType): string {
  const d = new Date((time as number) * 1000);
  switch (type) {
    case TickMarkType.Year: return String(d.getUTCFullYear());
    case TickMarkType.Month: return MON[d.getUTCMonth()];
    case TickMarkType.DayOfMonth: return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
    default: return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }
}

/** Crosshair label: "Wed 3 Dec '26 11:15" (intraday) or "Wed 3 Dec '26" (daily and longer). */
export function crosshairTime(time: Time, intraday: boolean): string {
  const d = new Date((time as number) * 1000);
  const day = `${DAY[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(2)}`;
  return intraday ? `${day} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : day;
}

/** Same calendar day (IST) */
export const sameDay = (a: number, b: number) => Math.floor(a / 86400) === Math.floor(b / 86400);

/** "02:25" or "1:02:25": time left in the current candle */
export function countdown(sec: number): string {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Keeps the price chart and the indicator panes under it scrolled and zoomed together (they share the same bars). */
export class ChartSync {
  private charts = new Set<IChartApi>();
  private busy = false;

  /** `lead`: the price chart. It pushes its view to the panes; a pane joining later copies the price chart's view. */
  add(chart: IChartApi, lead = false): () => void {
    if (!lead) {
      const first = [...this.charts][0];
      const r = first?.timeScale().getVisibleLogicalRange();
      if (r) chart.timeScale().setVisibleLogicalRange(r);
    }
    const on = (range: LogicalRange | null) => {
      if (this.busy || !range) return;
      this.busy = true;
      try { this.charts.forEach((c) => { if (c !== chart) c.timeScale().setVisibleLogicalRange(range); }); }
      finally { this.busy = false; }
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(on);
    this.charts.add(chart);
    if (lead) on(chart.timeScale().getVisibleLogicalRange());
    return () => { chart.timeScale().unsubscribeVisibleLogicalRangeChange(on); this.charts.delete(chart); };
  }
}

/** Width of the price axis on every pane, so the bars of the price chart and the RSI pane line up. */
export const AXIS_WIDTH = 66;
