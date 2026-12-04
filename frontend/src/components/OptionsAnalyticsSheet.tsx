/** Options analytics (from the option chain): summary, open interest by strike, change in OI, ATM straddle, PCR and ATM IV. */
import { Check } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useIsDark } from "../theme";
import { api } from "../services/api";
import { Sheet } from "./ui";

interface Summary {
  underlying: string; expiry: string; spot: { ltp: number | null; pct: number | null }; future: number | null;
  vix: { ltp: number; pct: number | null } | null; atm_strike: number | null; atm_iv: number | null; max_pain: number | null;
  oi_support: number | null; oi_resistance: number | null; rows: { strike: number; call_oi: number; put_oi: number }[];
  total_call_oi: number; total_put_oi: number; pcr: number | null; strikes: number;
}
interface Pt { t: number; v: number }
interface ChangeRow { strike: number; call: number | null; put: number | null }
interface History {
  price: Pt[]; straddle: Pt[]; atm_iv: Pt[]; pcr: Pt[]; strikes: number;
  oi_change: Record<string, { rows: ChangeRow[]; call: number; put: number; pcr_change: number | null }>; day_change: ChangeRow[];
}

/** chart colours for the light and the dark theme */
const LIGHT = { CALL: "#d33a3a", PUT: "#136b43", BROWN: "#7a4a04", GREY: "#b9b9b9", AXIS: "#333", GRID: "#e6e6e6", ZERO: "#bdbdbd", BASE: "#d9d9d9", HOVER: "#000", RING: "#fff" };
const DARK = { CALL: "#e0544c", PUT: "#2f9e6a", BROWN: "#d39a4c", GREY: "#6a6a6a", AXIS: "#a3a3a3", GRID: "#2e2e2e", ZERO: "#555", BASE: "#3a3a3a", HOVER: "#fff", RING: "#171717" };
const useTones = () => (useIsDark() ? DARK : LIGHT);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const expiryText = (iso: string) => { const [, m, d] = iso.split("-").map(Number); return `${d} ${MON[m - 1]}`; };
const strikeLabel = (k: number) => (Number.isInteger(k) ? String(k) : String(+k.toFixed(2)));
/** 3.42Cr · 80L · 16.45K · 950 (sign kept when asked) */
function short(n: number, signed = false, digits = 2): string {
  const a = Math.abs(n), sign = n < 0 ? "-" : signed && n > 0 ? "+" : "";
  const f = (x: number) => String(+x.toFixed(digits));
  if (a >= 1e7) return `${sign}${f(a / 1e7)}Cr`;
  if (a >= 1e5) return `${sign}${f(a / 1e5)}L`;
  if (a >= 1e3) return `${sign}${f(a / 1e3)}K`;
  return `${sign}${f(a)}`;
}
function niceTicks(min: number, max: number, count = 4): number[] {
  if (!(max > min)) return [min];
  const raw = (max - min) / count, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  const end = Math.ceil(max / step - 1e-9) * step;   // the top tick covers the highest value
  for (let v = Math.floor(min / step + 1e-9) * step; v <= end + step * 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}
const hhmm = (t: number) => { const d = new Date(t * 1000); const h = d.getUTCHours(); return `${String(h % 12 || 12).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
const dayMon = (t: number) => { const d = new Date(t * 1000); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`; };

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el); setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function Section({ title, sub, right, children }: { title: string; sub?: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="px-4 pt-7 pb-7 border-b border-line">
      <div className="flex items-start justify-between gap-3">
        <div><h3 className="text-[20px] leading-tight">{title}</h3>{sub && <div className="text-[15px] text-muted mt-0.5">{sub}</div>}</div>
        {right}
      </div>
      {children}
    </section>
  );
}
function Legend({ items }: { items: [string, string][] }) {
  return (
    <div className="flex items-center gap-5 text-[14.5px] text-[#444] dark:text-[#bdbdbd]">
      {items.map(([c, l]) => <span key={l} className="flex items-center gap-1.5"><span className="h-[11px] w-[11px] rounded-full" style={{ background: c }} />{l}</span>)}
    </div>
  );
}
function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
            className={`relative h-[26px] w-[40px] rounded-full border-[1.5px] border-ink transition-colors ${on ? "bg-ink" : ""}`}>
      <span className={`absolute top-[2px] h-[19px] w-[19px] rounded-full transition-all duration-200 ${on ? "left-[17px] bg-onink" : "left-[2px] bg-[#444] dark:bg-[#bdbdbd]"}`} />
    </button>
  );
}
function Tag({ children, tone }: { children: ReactNode; tone: "green" | "red" | "amber" }) {
  const cls = tone === "green" ? "bg-[#cde9da] dark:bg-[#16352a] text-[#17784a] dark:text-[#3fb07e]" : tone === "red" ? "bg-[#fde2e2] dark:bg-[#3a1f1f] text-[#d33a3a] dark:text-[#e8736b]" : "bg-[#fbefd9] dark:bg-[#3a2e1a] text-[#6b4a12] dark:text-[#e0a24a] border border-[#efd8ad] dark:border-[#5a4520]";
  return <span className={`px-1.5 py-[1px] rounded-[4px] text-[12px] leading-[16px] whitespace-nowrap ${cls}`}>{children}</span>;
}

/** Grouped bars per strike (call left, put right), a dashed spot line with its label, and tags on chosen strikes.
 *  Values may be negative (change in OI): bars then grow down from the zero line. */
function StrikeBars({ rows, spot, spotLabel, tags }: {
  rows: { strike: number; call: number | null; put: number | null }[]; spot: number | null; spotLabel: string;
  tags: { strike: number; node: ReactNode }[];
}) {
  const [box, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const { CALL, PUT, AXIS, GRID, ZERO, HOVER } = useTones();
  const H = 230, top = 34, plotH = 150, axisW = 52, labelH = 44, padL = 14;
  const vals = rows.flatMap((r) => [r.call ?? 0, r.put ?? 0]);
  const lo = Math.min(0, ...vals), hi = Math.max(1, ...vals);
  const ticks = niceTicks(lo, hi, 4);
  const yMin = Math.min(lo, ticks[0]), yMax = Math.max(hi, ticks[ticks.length - 1]);
  const plotW = Math.max(0, w - axisW);
  const slot = rows.length ? (plotW - padL) / rows.length : 0;
  const bw = Math.max(3, Math.min(9, slot * 0.2));
  const y = (v: number) => top + plotH - ((v - yMin) / (yMax - yMin || 1)) * plotH;
  const xOf = (i: number) => padL + slot * i + slot / 2;
  // the spot between two strikes, interpolated
  let spotX: number | null = null;
  if (spot != null && rows.length > 1) {
    const i = rows.findIndex((r) => r.strike >= spot);
    if (i > 0) spotX = xOf(i - 1) + ((spot - rows[i - 1].strike) / (rows[i].strike - rows[i - 1].strike)) * slot;
    else if (i === 0) spotX = xOf(0);
  }
  const hr = hover != null ? rows[hover] : null;
  return (
    <div ref={box} className="relative mt-3 select-none" style={{ height: H + labelH - 20 }}
         onPointerLeave={() => setHover(null)}
         onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const i = Math.floor((e.clientX - r.left - padL) / (slot || 1)); setHover(i >= 0 && i < rows.length ? i : null); }}>
      {w > 0 && (
        <svg width={w} height={H + labelH - 20} className="block">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={0} x2={plotW} y1={y(t)} y2={y(t)} stroke={t === 0 && lo < 0 ? ZERO : GRID} strokeDasharray="4 5" />
              <text x={plotW + 14} y={y(t) + 4} fontSize="12" fill={AXIS}>{short(t, false, 1)}</text>
            </g>
          ))}
          {hover != null && <rect x={padL + slot * hover} y={top} width={slot} height={plotH} fill={HOVER} opacity="0.05" />}
          {rows.map((r, i) => {
            const cx = xOf(i);
            const bar = (v: number | null, x: number, c: string) => v == null ? null : (
              <rect x={x} y={Math.min(y(v), y(0))} width={bw} height={Math.max(v === 0 ? 0 : 1, Math.abs(y(v) - y(0)))} fill={c} />
            );
            return (
              <g key={r.strike}>
                {bar(r.call, cx - bw - 1, CALL)}
                {bar(r.put, cx + 1, PUT)}
                <text transform={`translate(${cx + 4}, ${top + plotH + 12}) rotate(-62)`} textAnchor="end" fontSize="12" fill={AXIS}>{strikeLabel(r.strike)}</text>
              </g>
            );
          })}
          {spotX != null && <line x1={spotX} x2={spotX} y1={18} y2={top + plotH} stroke="#9a9a9a" strokeDasharray="4 4" />}
        </svg>
      )}
      {spotX != null && <span className="absolute -translate-x-1/2 top-0 px-2 py-0.5 rounded-lg bg-[#e8e8e8] dark:bg-[#2a2a2a] text-[13px] whitespace-nowrap" style={{ left: spotX }}>{spotLabel}</span>}
      {w > 0 && (() => {
        // tags sit above their strike's bars; one that would overlap an earlier tag is lifted above it
        const placed: { x: number; top: number }[] = [];
        return tags.map((t) => {
          const i = rows.findIndex((r) => r.strike === t.strike);
          if (i < 0) return null;
          const r = rows[i], peak = Math.max(r.call ?? 0, r.put ?? 0, 0);
          const x = Math.min(Math.max(xOf(i), 70), plotW - 30);
          let top = y(peak) - 3;
          for (const p of placed) if (Math.abs(p.x - x) < 120 && Math.abs(p.top - top) < 22) top = p.top - 22;
          placed.push({ x, top });
          return <span key={t.strike} className="absolute -translate-x-1/2 -translate-y-full flex z-[2]" style={{ left: x, top }}>{t.node}</span>;
        });
      })()}
      {hr && (
        <div className="absolute z-[3] pointer-events-none rounded-lg bg-pop shadow-float border border-line px-2.5 py-1.5 text-[12.5px] whitespace-nowrap"
             style={{ left: Math.min(Math.max(xOf(hover!) - 60, 0), Math.max(0, w - 140)), top: top + plotH - 64 }}>
          <div className="font-medium">Strike {strikeLabel(hr.strike)}</div>
          <div><span style={{ color: CALL }}>●</span> Call {hr.call != null ? short(hr.call, lo < 0) : "—"}</div>
          <div><span style={{ color: PUT }}>●</span> Put {hr.put != null ? short(hr.put, lo < 0) : "—"}</div>
        </div>
      )}
    </div>
  );
}

/** The metric line (brown) over time with the underlying price drawn faintly behind it (shape only, no second axis). */
function TimeLine({ data, price, label, digits = 2 }: { data: Pt[]; price: Pt[]; label: string; digits?: number }) {
  const [box, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const { BROWN, GREY, AXIS, GRID, BASE, RING } = useTones();
  const H = 250, top = 14, plotH = 200, axisW = 66;
  if (!data.length) return <div className="h-[120px] grid place-items-center text-[14px] text-muted">No data yet</div>;
  // points are evenly spaced, like the broker's charts: the overnight gap takes no room
  const t0 = data[0].t, t1 = data[data.length - 1].t, n = data.length;
  const vals = data.map((d) => d.v);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.06; lo -= pad; hi += pad;
  const plotW = Math.max(0, w - axisW), runW = plotW - 30;   // leave room for the dashed end and badge
  const xi = (i: number) => (n > 1 ? (i / (n - 1)) * runW : runW / 2);
  const y = (v: number) => top + plotH - ((v - lo) / (hi - lo)) * plotH;
  const priceAt = (t: number) => { let v: number | null = null; for (const p of price) { if (p.t <= t) v = p.v; else break; } return v; };
  const pAt = data.map((d) => priceAt(d.t));
  const pv = pAt.filter((v): v is number => v != null), plo = Math.min(...pv), phi = Math.max(...pv);
  const py = (v: number) => top + plotH - ((v - plo) / (phi - plo || 1)) * plotH * 0.96;
  /** smooth line through the points (Catmull-Rom as cubic Beziers) */
  const curve = (pts: [number, number][]) => {
    if (pts.length < 2) return "";
    let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
      d += `C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
    }
    return d;
  };
  const ticks = Array.from({ length: 6 }, (_, i) => lo + ((hi - lo) * i) / 5);
  const last = data[data.length - 1];
  const hp = hover != null ? data[hover] : null;
  return (
    <div ref={box} className="relative mt-3 select-none" style={{ height: H + 30 }}
         onPointerLeave={() => setHover(null)}
         onPointerMove={(e) => {
           const r = e.currentTarget.getBoundingClientRect();
           setHover(Math.min(n - 1, Math.max(0, Math.round(((e.clientX - r.left) / (runW || 1)) * (n - 1)))));
         }}>
      {w > 0 && (
        <svg width={w} height={H} className="block">
          {ticks.map((t, i) => (
            <g key={i}>
              <line x1={0} x2={plotW} y1={y(t)} y2={y(t)} stroke={GRID} strokeDasharray="4 5" />
              <text x={plotW + 22} y={y(t) + 4} fontSize="12" fill={AXIS}>{t.toFixed(digits)}</text>
            </g>
          ))}
          <line x1={0} x2={plotW} y1={top + plotH} y2={top + plotH} stroke={BASE} />
          {pv.length > 1 && <path d={curve(pAt.flatMap((v, i) => (v == null ? [] : [[xi(i), py(v)] as [number, number]])))} fill="none" stroke={GREY} strokeWidth="1.6" />}
          <path d={curve(data.map((d, i) => [xi(i), y(d.v)]))} fill="none" stroke={BROWN} strokeWidth="2.6" strokeLinecap="round" />
          <line x1={xi(n - 1)} x2={plotW} y1={y(last.v)} y2={y(last.v)} stroke={BROWN} strokeWidth="2.4" strokeDasharray="5 4" />
          {hp && <line x1={xi(hover!)} x2={xi(hover!)} y1={top} y2={top + plotH} stroke="#888" strokeDasharray="3 3" />}
          {hp && <circle cx={xi(hover!)} cy={y(hp.v)} r="4.5" fill={BROWN} stroke={RING} strokeWidth="2" />}
        </svg>
      )}
      {w > 0 && (
        <span className="absolute -translate-y-1/2 rounded-md px-2 py-[1px] text-white text-[13.5px] tabular-nums" style={{ left: plotW + 6, top: y(last.v), background: BROWN }}>
          {last.v.toFixed(digits)}
        </span>
      )}
      <div className="absolute left-0 text-[12.5px] leading-tight" style={{ top: H - 26 }}><div>{hhmm(t0)}</div><div className="text-muted">{dayMon(t0)}</div></div>
      <div className="absolute text-[12.5px] leading-tight text-right" style={{ top: H - 26, right: axisW - 4 }}><div>{hhmm(t1)}</div><div className="text-muted">{dayMon(t1)}</div></div>
      {hp && (
        <div className="absolute z-[3] pointer-events-none rounded-lg bg-pop shadow-float border border-line px-2.5 py-1.5 text-[12.5px] whitespace-nowrap"
             style={{ left: Math.min(Math.max(xi(hover!) - 70, 0), Math.max(0, w - 160)), top: 4 }}>
          <div className="text-muted">{dayMon(hp.t)}, {hhmm(hp.t)}</div>
          <div><span style={{ color: BROWN }}>●</span> {label} {hp.v.toFixed(digits)}</div>
          {pAt[hover!] != null && <div><span style={{ color: GREY }}>●</span> Price {pAt[hover!]!.toFixed(2)}</div>}
        </div>
      )}
    </div>
  );
}

const CHANGE_CHIPS: [string, string][] = [["5", "5 Min"], ["10", "10 Min"], ["15", "15 Min"], ["30", "30 Min"], ["60", "1 Hr"]];

export default function OptionsAnalyticsSheet({ open, onClose, underlying, expiry }: { open: boolean; onClose: () => void; underlying: string; expiry: string }) {
  const [sum, setSum] = useState<Summary | null>(null);
  const { CALL, PUT, BROWN, GREY } = useTones();
  const [hist, setHist] = useState<History | null>(null);
  const [err, setErr] = useState("");
  const [histErr, setHistErr] = useState("");
  const [showChange, setShowChange] = useState(false);
  const [win, setWin] = useState("5");

  useEffect(() => {
    if (!open || !expiry) return;
    let stop = false;
    setErr("");
    const load = () => api<Summary>(`/api/derivatives/${underlying}/analytics?expiry=${expiry}`).then((s) => !stop && setSum(s)).catch((e) => !stop && setErr(e.message));
    const loadHist = () => api<History>(`/api/derivatives/${underlying}/analytics/history?expiry=${expiry}`)
      .then((h) => { if (!stop) { setHist(h); setHistErr(""); } }).catch((e) => !stop && setHistErr(e.message));
    load(); loadHist();
    const t1 = setInterval(load, 15000), t2 = setInterval(loadHist, 120000);
    return () => { stop = true; clearInterval(t1); clearInterval(t2); };
  }, [open, underlying, expiry]);
  useEffect(() => { setSum(null); setHist(null); }, [underlying, expiry]);

  const exp = expiry ? `Expiry: ${expiryText(expiry)}` : "";
  const spotLabel = `${underlying} ${sum?.spot.ltp != null ? sum.spot.ltp.toFixed(2) : ""}`;
  const oiRows = useMemo(() => {
    if (!sum) return [];
    if (showChange && hist) return hist.day_change;
    return sum.rows.map((r) => ({ strike: r.strike, call: r.call_oi, put: r.put_oi }));
  }, [sum, hist, showChange]);
  const oiTags = useMemo(() => {
    if (!sum) return [];
    const out: { strike: number; node: ReactNode }[] = [];
    const s = sum.oi_support, r = sum.oi_resistance;
    if (s != null && s === r) out.push({ strike: s, node: <><Tag tone="green">OI support</Tag><Tag tone="red">OI resistance</Tag></> });
    else {
      if (s != null) out.push({ strike: s, node: <Tag tone="green">OI support</Tag> });
      if (r != null) out.push({ strike: r, node: <Tag tone="red">OI resistance</Tag> });
    }
    if (sum.max_pain != null && !out.some((t) => t.strike === sum.max_pain)) out.push({ strike: sum.max_pain, node: <Tag tone="amber">Max Pain</Tag> });
    return out;
  }, [sum]);
  const ch = hist?.oi_change[win];
  const pct = (v: number | null | undefined) => (v == null ? "" : `(${Math.abs(v).toFixed(2)}%)`);
  const pctCls = (v: number | null | undefined) => (v == null ? "" : v < 0 ? "text-down" : "text-up");
  const histNote = histErr ? <div className="mt-3 text-[13.5px] text-down">{histErr}</div>
    : <div className="mt-3 space-y-2"><div className="skeleton h-40 w-full" /><div className="text-[12.5px] text-muted">Loading history from the broker (first time can take ~30 s)…</div></div>;

  return (
    <Sheet open={open} onClose={onClose} label="Options analytics">
      <div className="min-h-[88vh] pb-[calc(16px+env(safe-area-inset-bottom))]">
        <div className="px-4 pt-3 pb-3.5 border-b border-line text-[21px]">{underlying}</div>
        {err && <div className="px-4 pt-4 text-[14px] text-down" role="alert">{err}</div>}

        <Section title="Summary" right={<span className="text-[15.5px] text-muted pt-1">{exp}</span>}>
          {!sum ? <div className="skeleton h-40 mt-4" /> : (
            <div className="grid grid-cols-[1.4fr_1.05fr_0.95fr] gap-x-2 gap-y-7 mt-5 text-[16px] [&_.v]:whitespace-nowrap">
              <div><div className="text-[#333] dark:text-[#d4d4d4]">LTP</div><div className="v mt-1 text-[17px] tabular-nums">{sum.spot.ltp?.toFixed(2) ?? "—"} <span className={`text-[15px] ${pctCls(sum.spot.pct)}`}>{pct(sum.spot.pct)}</span></div></div>
              <div><div className="text-[#333] dark:text-[#d4d4d4]">Future</div><div className="v mt-1 text-[17px] tabular-nums">{sum.future?.toFixed(2) ?? "—"}</div></div>
              <div />
              <div><div className="text-[#333] dark:text-[#d4d4d4]">OI support</div><div className="v mt-1 text-[17px] tabular-nums text-up">{sum.oi_support != null ? strikeLabel(sum.oi_support) : "—"}</div></div>
              <div><div className="text-[#333] dark:text-[#d4d4d4]">OI resistance</div><div className="v mt-1 text-[17px] tabular-nums text-down">{sum.oi_resistance != null ? strikeLabel(sum.oi_resistance) : "—"}</div></div>
              <div><div className="text-[#333] dark:text-[#d4d4d4]">Max Pain</div><div className="v mt-1 text-[17px] tabular-nums">{sum.max_pain != null ? strikeLabel(sum.max_pain) : "—"}</div></div>
              <div><div className="text-[#333] dark:text-[#d4d4d4]">India VIX</div><div className="v mt-1 text-[17px] tabular-nums">{sum.vix?.ltp.toFixed(2) ?? "—"} <span className={`text-[15px] ${pctCls(sum.vix?.pct)}`}>{pct(sum.vix?.pct)}</span></div></div>
              <div><div className="text-[#333] dark:text-[#d4d4d4]">ATM IV</div><div className="v mt-1 text-[17px] tabular-nums">{sum.atm_iv?.toFixed(2) ?? "—"}</div></div>
            </div>
          )}
        </Section>

        <Section title="Open Interest" sub={exp}
                 right={<span className="flex items-center gap-3 pt-1"><span className="text-[15.5px] text-[#444] dark:text-[#bdbdbd]">Show change in OI</span><Toggle on={showChange} onChange={setShowChange} label="Show change in OI" /></span>}>
          {!sum ? <div className="skeleton h-48 mt-4" /> : showChange && !hist ? histNote : (
            <>
              <StrikeBars rows={oiRows} spot={sum.spot.ltp} spotLabel={spotLabel} tags={showChange ? [] : oiTags} />
              <div className="mt-1"><Legend items={[[CALL, showChange ? "Call OI Change" : "Call OI"], [PUT, showChange ? "Put OI Change" : "Put OI"]]} /></div>
              <div className="mt-4 rounded-[16px] border border-line px-4 py-3.5">
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[15px] text-[#444] dark:text-[#bdbdbd]">
                  <span>Total Call OI <b className="font-medium text-ink">{short(sum.total_call_oi)}</b></span>
                  <span>Total Put OI <b className="font-medium text-ink">{short(sum.total_put_oi)}</b></span>
                  <span>PCR <b className="font-medium text-ink">{sum.pcr ?? "—"}</b></span>
                </div>
                <div className="text-[13.5px] text-[#555] dark:text-[#a3a3a3] mt-1.5">Aggregated values for {sum.strikes} strikes around ATM{showChange ? " · change since the previous session" : ""}</div>
              </div>
            </>
          )}
        </Section>

        <Section title="Change in Open Interest" sub={exp}>
          {!hist || !ch ? histNote : (
            <>
              <StrikeBars rows={ch.rows} spot={sum?.spot.ltp ?? null} spotLabel={spotLabel} tags={[]} />
              <div className="mt-1"><Legend items={[[CALL, "Call OI Change"], [PUT, "Put OI Change"]]} /></div>
              <div className="mt-4 flex items-center gap-3">
                <span className="text-[16px] text-[#444] dark:text-[#bdbdbd] shrink-0">Last:</span>
                <div className="flex gap-2.5 overflow-x-auto no-scrollbar">
                  {CHANGE_CHIPS.map(([k, l]) => (
                    <button key={k} onClick={() => setWin(k)}
                            className={`shrink-0 h-[32px] px-5 rounded-full flex items-center gap-2 text-[16px] ${win === k ? "border-[1.5px] border-ink" : "border border-line text-[#555] dark:text-[#a3a3a3] hover:border-[#cfcfcf] dark:hover:border-[#4a4a4a]"}`}>
                      {l}{win === k && <Check size={16} strokeWidth={1.8} />}
                    </button>
                  ))}
                </div>
              </div>
              <div className="mt-4 rounded-[16px] border border-line px-4 py-3.5 text-[15px] text-[#444] dark:text-[#bdbdbd]">
                <div className="flex flex-wrap gap-x-6 gap-y-1">
                  <span>Call OI Change <b className="font-medium text-ink">{short(ch.call, true)}</b></span>
                  <span>Put OI Change <b className="font-medium text-ink">{short(ch.put, true)}</b></span>
                  <span>PCR OI Change <b className="font-medium text-ink">{ch.pcr_change != null ? `${ch.pcr_change > 0 ? "+" : ""}${ch.pcr_change.toFixed(2)}` : "—"}</b></span>
                </div>
                <div className="text-[13.5px] text-[#555] dark:text-[#a3a3a3] mt-1.5">Aggregated values for {hist.strikes} strikes around ATM</div>
              </div>
            </>
          )}
        </Section>

        {([["ATM Straddle", "straddle", 2], ["Put Call Ratio (PCR)", "pcr", 2], ["ATM IV", "atm_iv", 1]] as const).map(([title, k, digits]) => (
          <Section key={k} title={title}>
            <div className="flex items-center justify-between mt-4">
              <Legend items={[[GREY, "Price"], [BROWN, k === "pcr" ? "PCR" : title]]} />
              <span className="text-[15.5px] text-muted">{exp}</span>
            </div>
            {!hist ? histNote : <TimeLine data={hist[k]} price={hist.price} label={k === "pcr" ? "PCR" : title} digits={digits} />}
          </Section>
        ))}
      </div>
    </Sheet>
  );
}
