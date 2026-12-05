import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useIsDark } from "../theme";
import { useLiveTick } from "../utils/liveSocket";

export interface SessionPoint { t: number; v: number }

/**
 * One session as a soft area line, drawn like the SAHI app's home-screen chart: the end of the previous session faded on the left,
 * points evenly spaced (no overnight gap), the value scale on the right (high, low and round levels in between, dashed), the last value
 * in a coloured tag, and the first and last time with their date under the line. Red when the session is down, green when it is up.
 * `t` is IST wall time as epoch seconds (chart time); a live tick moves the last point.
 */
export default function SessionChart({ points, sessionStart, reference, height = 274, live, format }: {
  points: SessionPoint[]; sessionStart: number | null; reference: number | null; height?: number;
  live?: { exchange?: string | null; token?: string | null }; format?: (v: number) => string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const dark = useIsDark();
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el); setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const { tick, fresh } = useLiveTick(live?.exchange ?? undefined, live?.token ?? undefined);
  const [lastLive, setLastLive] = useState<number | null>(null);
  useEffect(() => { setLastLive(null); }, [points]);
  useEffect(() => { if (fresh && tick && tick.ltp > 0) setLastLive(tick.ltp); }, [tick, fresh]);

  const pts = useMemo(() => {
    if (!points.length || lastLive == null) return points;
    const out = points.slice();
    out[out.length - 1] = { ...out[out.length - 1], v: lastLive };
    return out;
  }, [points, lastLive]);

  const fmt = format ?? ((v: number) => axisText(v));
  const n = pts.length;
  const AXIS = 26, GAP = 8, TOP = 7, X_LABELS = 30;     // measured: 302 px plot, labels 8 px to its right, 237 px tall
  const plotW = Math.max(10, w - AXIS - GAP);
  const plotH = height - TOP - X_LABELS;
  const vals = pts.map((p) => p.v);
  const hi = n ? Math.max(...vals) : 1, lo = n ? Math.min(...vals) : 0;
  const span = hi - lo || Math.abs(hi) * 0.01 || 1;
  const x = (i: number) => (n <= 1 ? plotW : (i / (n - 1)) * plotW);
  const y = (v: number) => TOP + (1 - (v - lo) / span) * plotH;
  const last = n ? pts[n - 1].v : 0;
  const down = reference != null ? last < reference : n > 1 && last < pts[0].v;
  const line = down ? "#f0386c" : (dark ? "#2bb383" : "#16a06c");
  const lineFaded = down ? "#eda6bb" : "#8fd3b8";
  const fill = down ? (dark ? "rgba(240,56,108,.16)" : "#feecec") : (dark ? "rgba(22,160,108,.16)" : "#e6f6ee");
  const fillFaded = fill;
  const tagBg = down ? "#e2333a" : "#16a06c";

  const split = sessionStart == null ? 0 : Math.max(0, pts.findIndex((p) => p.t >= sessionStart));
  const path = (from: number, to: number) => pts.slice(from, to + 1).map((p, k) => `${k ? "L" : "M"}${x(from + k).toFixed(2)},${y(p.v).toFixed(2)}`).join("");
  const area = (from: number, to: number) => `${path(from, to)}L${x(to).toFixed(2)},${TOP + plotH}L${x(from).toFixed(2)},${TOP + plotH}Z`;

  // value labels: the high and the low, and round levels between them that keep clear of those and of the last-value tag
  const levels = useMemo(() => {
    const out: { v: number; edge: boolean }[] = [{ v: hi, edge: true }, { v: lo, edge: true }];
    if (!n || hi === lo) return out;
    const step = niceStep(span / 4.5);
    for (let v = Math.ceil(lo / step) * step; v < hi; v += step) {
      const py = y(v);
      if (Math.abs(py - y(hi)) < 16 || Math.abs(py - y(lo)) < 16 || Math.abs(py - y(last)) < 18) continue;
      out.push({ v, edge: false });
    }
    return out;
  }, [hi, lo, span, last, n, plotH]); // eslint-disable-line react-hooks/exhaustive-deps

  const muted = dark ? "#8a8a8a" : "#5e5e5e";
  const grid = dark ? "#333" : "#ebebeb";
  const ink = dark ? "#efefef" : "#000";
  const first = n ? pts[0].t : 0, end = n ? pts[n - 1].t : 0;

  return (
    <div ref={box} className="relative w-full select-none" style={{ height }}>
      {w > 0 && n > 1 && (
        <svg width={w} height={height} className="absolute inset-0 overflow-visible" aria-label="Price chart" role="img">
          {levels.map(({ v, edge }) => (
            <g key={`${v}-${edge}`}>
              <line x1={0} x2={plotW} y1={y(v)} y2={y(v)} stroke={v === lo ? (dark ? "#444" : "#dcd8d8") : grid} strokeWidth={1} strokeDasharray={v === lo ? undefined : "5 4"} />
              <text x={plotW + GAP + 0.5} y={y(v) + 3.5} fill={muted} fontSize={9.8}>{fmt(v)}</text>
            </g>
          ))}
          {split > 0 && <path d={area(0, split)} fill={fillFaded} />}
          <path d={area(split, n - 1)} fill={fill} />
          {split > 0 && <path d={path(0, split)} fill="none" stroke={lineFaded} strokeWidth={1.7} strokeLinejoin="round" />}
          <path d={path(split, n - 1)} fill="none" stroke={line} strokeWidth={1.7} strokeLinejoin="round" />
          <g transform={`translate(${plotW + 1} ${y(last) - 6.5})`}>
            <rect width={AXIS + GAP + 5} height={13} rx={2.5} fill={tagBg} />
            <text x={3.5} y={10} fill="#fff" fontSize={10} fontWeight={500}>{fmt(last)}</text>
          </g>
          <g fontSize={10}>
            <text x={0} y={TOP + plotH + 13} fill={muted}>{timeText(first)}</text>
            <text x={0} y={TOP + plotH + 24} fill={ink} fontWeight={500}>{dateText(first)}</text>
            <text x={plotW} y={TOP + plotH + 13} fill={muted} textAnchor="end">{timeText(end)}</text>
            <text x={plotW} y={TOP + plotH + 24} fill={ink} fontWeight={500} textAnchor="end">{dateText(end)}</text>
          </g>
        </svg>
      )}
    </div>
  );
}

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

/** 7958, 332.7, 12.35: whole numbers for big values, like the SAHI app's axis. */
export function axisText(v: number): string {
  const a = Math.abs(v);
  const d = a >= 1000 ? 0 : a >= 100 ? 1 : 2;
  return Number(v.toFixed(d)).toString();
}

const ist = (t: number) => new Date(t * 1000);   // chart time: IST wall clock stored as UTC
export const timeText = (t: number) => ist(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC" });
export const dateText = (t: number) => `${ist(t).getUTCDate()} ${ist(t).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" })}`;
