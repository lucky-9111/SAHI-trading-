import { ArrowLeftRight, Check, ChevronRight, Pencil, Plus, Settings, TrendingUp, Minus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { lockPageScroll, Segmented, Sheet, Switch } from "../components/ui";
import { useLiveTick } from "../utils/liveSocket";
import CandleChart, { type Candle, type Drawing, type DrawMode, type PriceLine } from "./CandleChart";
import { ChartSync } from "./chartUtils";

/** one row of the chart's (+) menu: "Buy 65 at 25,873.00 TRG" ... */
export interface PlusAction { key: string; badge?: "B" | "S"; label: string; onClick: () => void }
import RsiPane from "./RsiPane";
import { useCandles } from "./useCandles";

interface CandleResponse { candles: Candle[]; source: string; token?: string; exchange?: string; status: { state: string } }
/** seconds per candle of an intraday timeframe ("10m" = 600, "4h" = 14400); undefined for daily and longer */
export function tfSeconds(tf: string): number | undefined {
  const m = /^(\d+)(m|h)$/.exec(tf);
  return m ? Number(m[1]) * (m[2] === "h" ? 3600 : 60) : undefined;
}
// interval sheet of the scalper: minute / hour / day groups (custom minutes are added by the user)
const SCALPER_MINUTES = ["1m", "2m", "3m", "5m", "10m", "15m", "25m", "30m", "75m", "125m"];
const SCALPER_HOURS = ["1h", "4h"];
const SCALPER_DAYS: [string, string][] = [["1d", "1d"], ["1w", "1w"], ["1M", "1mo"]];
const CUSTOM_KEY = "sahi.intervals.custom";
function loadCustom(): string[] {
  try { return JSON.parse(localStorage.getItem(CUSTOM_KEY) ?? "[]"); } catch { return []; }
}

const INTERVALS: [string, string, string][] = [
  ["1m", "1m", "1 minute"], ["3m", "3m", "3 minutes"], ["5m", "5m", "5 minutes"], ["15m", "15m", "15 minutes"], ["30m", "30m", "30 minutes"],
  ["1h", "1h", "1 hour"], ["1d", "1D", "1 day"], ["1w", "1W", "1 week"], ["1M", "1M", "1 month"],
];
// range -> (button text, sheet text, calendar days, interval it switches to)
const RANGES: [string, string, string, number, string][] = [
  ["1d", "1d", "1 day", 1, "5m"], ["5d", "5d", "5 days", 7, "15m"], ["1m", "1M", "1 month", 31, "1h"],
  ["3m", "3M", "3 months", 92, "1d"], ["6m", "6M", "6 months", 183, "1d"], ["1y", "1Y", "1 year", 366, "1d"], ["5y", "5Y", "5 years", 1827, "1w"],
];
const MA = { period: 20, color: "#f59e0b" };

interface Prefs { range: string; tf: string; rsi: boolean; ma: boolean; bb: boolean; type: "candles" | "line"; volume: boolean; grid: boolean }
const DEFAULTS: Prefs = { range: "1d", tf: "5m", rsi: true, ma: false, bb: false, type: "candles", volume: true, grid: false };
const PREFS_KEY = "sahi.chart.v1";

function loadPrefs(key: string, base: Prefs): Prefs {
  try { return { ...base, ...JSON.parse(localStorage.getItem(key) ?? "{}") }; } catch { return base; }
}
function readList(key: string): Drawing[] {
  try { return JSON.parse(localStorage.getItem(key) ?? "[]"); } catch { return []; }
}
/** Horizontal lines are price levels, so one list per symbol is shown on every timeframe; trend lines stay per timeframe
 *  (their ends are bar times). Levels saved by older versions under a single timeframe are moved into the shared list once. */
function loadDrawings(levelsKey: string, drawKey: string): Drawing[] {
  let levels = readList(levelsKey);
  try {
    const prefix = drawKey.slice(0, drawKey.lastIndexOf(".") + 1);
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(prefix)) continue;
      const list = readList(k);
      const old = list.filter((d) => d.kind === "hline");
      if (!old.length) continue;
      levels = [...levels, ...old.filter((d) => !levels.some((l) => l.kind === "hline" && d.kind === "hline" && Math.abs(l.price - d.price) < 1e-9))];
      localStorage.setItem(k, JSON.stringify(list.filter((d) => d.kind !== "hline")));
    }
    localStorage.setItem(levelsKey, JSON.stringify(levels));
  } catch { /* private mode */ }
  return [...levels, ...readList(drawKey).filter((d) => d.kind !== "hline")];
}

/** One of the five boxes under the chart: a value (or icon) over its name. */
function Tool({ top, label, onClick, on }: { top: ReactNode; label: string; onClick: () => void; on?: boolean }) {
  return (
    <button onClick={onClick}
            className={`min-w-0 h-[46px] lg:h-[52px] rounded-[12px] border flex flex-col items-center justify-center gap-[1px] px-1 press active:bg-soft ${on ? "border-ink" : "border-line hover:border-[#cfcfcf] dark:hover:border-[#4a4a4a]"}`}>
      <span className="h-[18px] flex items-center text-[13.5px] lg:text-[14.5px] leading-none text-ink">{top}</span>
      <span className="text-[12.5px] lg:text-[13.5px] leading-tight text-ink truncate max-w-full">{label}</span>
    </button>
  );
}

/** 3-column pills of intervals; the chosen one has a dark border and a tick. */
function IntervalGrid({ items, value, onPick }: { items: [string, string][]; value: string; onPick: (tf: string) => void }) {
  return (
    <div className="grid grid-cols-3 gap-x-3 gap-y-3">
      {items.map(([t, label]) => (
        <button key={t} onClick={() => onPick(t)}
                className={`h-[32px] rounded-full flex items-center justify-center gap-2 text-[15.5px] press ${t === value ? "border-[1.5px] border-ink text-ink" : "border border-line text-[#444] dark:text-[#bdbdbd] hover:border-[#cfcfcf] dark:hover:border-[#4a4a4a]"}`}>
          {label}{t === value && <Check size={16} strokeWidth={1.8} />}
        </button>
      ))}
    </div>
  );
}

function SheetTitle({ children }: { children: ReactNode }) {
  return <h2 className="font-serif text-[24px] lg:text-[28px] text-center pt-3 pb-3">{children}</h2>;
}
function PickRow({ label, on, onClick }: { label: string; on: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} className="row-hl w-full flex items-center justify-between py-4 border-b border-line last:border-0 text-[16px] lg:text-[17px] active:bg-soft">
      <span className={on ? "font-medium" : ""}>{label}</span>{on && <Check size={20} strokeWidth={2} />}
    </button>
  );
}
function SwitchRow({ label, sub, on, onChange }: { label: string; sub?: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 py-4 border-b border-line last:border-0">
      <div><div className="text-[16px] lg:text-[17px]">{label}</div>{sub && <div className="text-[13px] lg:text-[14px] text-muted mt-0.5">{sub}</div>}</div>
      <Switch on={on} onChange={onChange} label={label} />
    </div>
  );
}

export default function ChartView({ symbol, exchange, height = 300, lines, onLineDrag, variant = "page", prefsKey = PREFS_KEY,
  tf: tfProp, onTf, menuOpen = false, onMenuClose, crosshairAt, onCrosshair, orderArm = false, onOrderPrice, plusActions }: {
  symbol: string; exchange: string; height?: number; lines?: PriceLine[];
  onLineDrag?: (id: string, price: number) => Promise<boolean>;
  /** "scalper": no tool boxes or full screen; the interval pill of the card opens one sheet with the tools and every interval */
  variant?: "page" | "scalper"; prefsKey?: string;
  /** controlled interval (the scalper syncs it between charts) */
  tf?: string; onTf?: (tf: string) => void;
  menuOpen?: boolean; onMenuClose?: () => void;
  crosshairAt?: number | null; onCrosshair?: (time: number | null) => void;
  /** armed: the next tap on the chart reports its price (for a from-chart order / alert) instead of moving the crosshair */
  orderArm?: boolean; onOrderPrice?: (price: number) => void;
  /** the crosshair's (+): order rows for that price (Draw horizontal line is always added). Page charts only */
  plusActions?: (price: number) => PlusAction[];
}) {
  const scalper = variant === "scalper";
  const [prefs, setPrefs] = useState<Prefs>(() => loadPrefs(prefsKey, scalper ? { ...DEFAULTS, rsi: false, tf: "5m" } : DEFAULTS));
  const set = (p: Partial<Prefs>) => setPrefs((old) => {
    const next = { ...old, ...p };
    try { localStorage.setItem(prefsKey, JSON.stringify(next)); } catch { /* private mode */ }
    return next;
  });
  const tf = tfProp ?? prefs.tf;
  const setTf = (t: string) => { if (onTf) onTf(t); else set({ tf: t }); };
  const [custom, setCustom] = useState<string[]>(loadCustom);
  const [adding, setAdding] = useState(false);
  const [newMin, setNewMin] = useState("");
  const addCustom = () => {
    const n = Math.round(Number(newMin));
    if (!(n >= 1 && n <= 375)) return;
    const t = `${n}m`;
    const next = SCALPER_MINUTES.includes(t) || custom.includes(t) ? custom : [...custom, t].sort((a, b) => parseInt(a) - parseInt(b));
    setCustom(next);
    try { localStorage.setItem(CUSTOM_KEY, JSON.stringify(next)); } catch { /* private mode */ }
    setAdding(false); setNewMin(""); setTf(t); onMenuClose?.();
  };
  const [plusAt, setPlusAt] = useState<number | null>(null);
  const [sheet, setSheet] = useState<"range" | "interval" | "indicators" | "drawing" | "settings" | null>(null);
  const [full, setFull] = useState(false);
  const [drawMode, setDrawMode] = useState<DrawMode>(null);
  const drawKey = `sahi.draw.${exchange}.${symbol}.${tf}`;
  const levelsKey = `sahi.levels.${exchange}.${symbol}`;
  const [drawings, setDrawings] = useState<Drawing[]>(() => loadDrawings(levelsKey, drawKey));
  useEffect(() => { setDrawings(loadDrawings(levelsKey, drawKey)); setDrawMode(null); }, [levelsKey, drawKey]);
  const saveDrawings = (d: Drawing[]) => {
    setDrawings(d);
    try {
      localStorage.setItem(levelsKey, JSON.stringify(d.filter((x) => x.kind === "hline")));
      localStorage.setItem(drawKey, JSON.stringify(d.filter((x) => x.kind !== "hline")));
    } catch { /* private mode */ }
  };

  const { data, error, loading, retrying, reload } = useCandles<CandleResponse>(symbol, exchange, tf);
  const { tick, fresh } = useLiveTick(data?.exchange, data?.token);
  const live = fresh && tick ? tick.ltp : null;
  const sync = useMemo(() => new ChartSync(), []);
  const ma = useMemo(() => (prefs.ma ? [MA] : []), [prefs.ma]);
  const range = RANGES.find((r) => r[0] === prefs.range) ?? RANGES[0];
  const interval = INTERVALS.find((i) => i[0] === tf) ?? [tf, tf, tf];

  // full screen: the page behind does not scroll, Esc leaves
  useEffect(() => {
    if (!full) return;
    const unlock = lockPageScroll();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setFull(false);
    window.addEventListener("keydown", onKey);
    return () => { unlock(); window.removeEventListener("keydown", onKey); };
  }, [full]);
  const [vh, setVh] = useState(() => window.innerHeight);
  useEffect(() => {
    const on = () => setVh(window.innerHeight);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const rsiH = full ? 130 : 112;
  const chartH = full ? Math.max(240, vh - 56 - 62 - (prefs.rsi ? rsiH : 0))
    : scalper ? Math.max(120, height - (prefs.rsi ? 96 : 0)) : height;

  const candles = data?.candles;
  const has = !!candles && candles.length > 0;
  const pickDraw = (m: DrawMode) => { setDrawMode(m); setSheet(null); };
  const wrapRef = useRef<HTMLDivElement>(null);

  return (
    <div ref={wrapRef} className={full ? "fixed inset-0 z-[65] bg-panel flex flex-col pt-safe" : ""}>
      {full && (
        <div className="h-14 shrink-0 flex items-center justify-between px-4 border-b border-line">
          <span className="text-[16px] font-medium truncate">{symbol} · {interval[1]}</span>
          <button aria-label="Close full screen" className="h-10 w-10 grid place-items-center rounded-full active:bg-soft" onClick={() => setFull(false)}><X size={22} /></button>
        </div>
      )}
      <div className="overflow-hidden lg:rounded-2xl">
        {loading && (
          <div className="skeleton mx-4 lg:mx-0 flex items-center justify-center" style={{ height: chartH }}>
            {retrying && <span className="text-[13px] text-muted">SAHI is busy, loading the chart again…</span>}
          </div>
        )}
        {error && (
          <div className="p-6 text-sm" role="alert" style={{ minHeight: chartH }}>
            <div className="font-medium text-down">Chart unavailable</div>
            <p className="text-muted mt-1">{error}</p>
            <button onClick={reload} className="mt-3 rounded-full border border-line px-3.5 py-1.5 text-[13px] hover:border-ink">Try again</button>
          </div>
        )}
        {data && !has && <div className="grid place-items-center text-[14px] text-muted" style={{ height: chartH }}>No candles for this interval yet.</div>}
        {has && (
          <CandleChart key={`${symbol}:${tf}`} candles={candles} ma={ma} height={chartH} lines={lines} showBB={prefs.bb} live={live}
                       tfSeconds={tfSeconds(tf)} onLineDrag={onLineDrag} type={prefs.type} showVolume={prefs.volume} grid={prefs.grid}
                       rangeDays={range[3]} sync={sync}
                       drawMode={orderArm ? "order" : drawMode} drawings={drawings} onDraw={(d) => { saveDrawings([...drawings, d]); setDrawMode(null); }}
                       onDrawingMove={(i, price) => saveDrawings(drawings.map((d, j) => (j === i && d.kind === "hline" ? { ...d, price } : d)))}
                       onPricePick={onOrderPrice}
                       fullscreen={full} onFullscreen={scalper ? undefined : () => setFull(!full)}
                       crosshairAt={crosshairAt} onCrosshair={onCrosshair} topMargin={scalper ? 0.17 : 0.1}
                       onPlus={scalper || orderArm ? undefined : setPlusAt} />
        )}
      </div>

      {drawMode && (
        <div className="mx-4 lg:mx-0 mt-2 flex items-center justify-between gap-3 rounded-xl bg-soft px-3.5 py-2 text-[13.5px] lg:text-[14.5px] animate-fade">
          <span>{drawMode === "hline" ? "Tap the chart to place a horizontal line" : "Tap two points on the chart for the trend line"}</span>
          <button className="font-medium underline underline-offset-2" onClick={() => setDrawMode(null)}>Cancel</button>
        </div>
      )}

      {!scalper && <div className="grid grid-cols-5 gap-2 lg:gap-2.5 px-4 lg:px-0 pt-4 pb-3">
        <Tool top={range[1]} label="Range" onClick={() => setSheet("range")} />
        <Tool top={interval[1]} label="Interval" onClick={() => setSheet("interval")} />
        <Tool top={<span className="font-serif italic text-[15px] lg:text-[16px]">fx</span>} label="Indicators" onClick={() => setSheet("indicators")} />
        <Tool top={<Pencil size={16} strokeWidth={1.7} />} label="Drawing" on={!!drawMode} onClick={() => setSheet("drawing")} />
        <Tool top={<Settings size={17} strokeWidth={1.7} />} label="Settings" onClick={() => setSheet("settings")} />
      </div>}

      {has && prefs.rsi && (
        <div className="border-t border-line">
          <RsiPane key={`${symbol}:${tf}`} candles={candles} live={live} tfSeconds={tfSeconds(tf)} sync={sync} height={scalper ? 96 : rsiH} />
        </div>
      )}

      {scalper && (
        <Sheet open={menuOpen} onClose={() => { setAdding(false); onMenuClose?.(); }} label="Chart interval">
          <div className="pb-[calc(16px+env(safe-area-inset-bottom))]">
            <div className="grid grid-cols-4 gap-2.5 px-4 pt-3 pb-4 border-b border-line">
              {([["range", <ArrowLeftRight size={18} strokeWidth={1.8} />, "Range"], ["indicators", <span className="font-serif italic text-[16px]">fx</span>, "Indicator"],
                 ["drawing", <Pencil size={17} strokeWidth={1.7} />, "Drawing"], ["settings", <Settings size={18} strokeWidth={1.7} />, "Settings"]] as const).map(([k, icon, label]) => (
                <button key={k} onClick={() => { onMenuClose?.(); setSheet(k); }}
                        className="h-[44px] rounded-[12px] bg-[#efefef] dark:bg-[#2a2a2a] flex flex-col items-center justify-center gap-0.5 text-[13px] press hover:bg-[#e8e8e8] dark:hover:bg-[#2a2a2a] active:brightness-95">
                  <span className="h-[18px] flex items-center">{icon}</span>{label}
                </button>
              ))}
            </div>
            <div className="px-4">
              <div className="flex items-center justify-between pt-6 pb-4">
                <span className="text-[17px]">Minute</span>
                <button onClick={() => setAdding(!adding)} className="flex items-center gap-2 text-[16px]"><Plus size={20} strokeWidth={1.6} /> Add interval</button>
              </div>
              {adding && (
                <div className="flex items-center gap-2 pb-4 animate-fade">
                  <input autoFocus className="input !py-2.5" type="number" inputMode="numeric" min={1} max={375} placeholder="Minutes (1 - 375)"
                         value={newMin} onChange={(e) => setNewMin(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addCustom()} />
                  <button className="btn h-[44px] px-5 bg-ink text-onink" onClick={addCustom}>Add</button>
                </div>
              )}
              <IntervalGrid items={[...SCALPER_MINUTES, ...custom].map((t) => [t, t])} value={tf} onPick={(t) => { setTf(t); onMenuClose?.(); }} />
              <div className="text-[17px] pt-6 pb-4">Hour</div>
              <IntervalGrid items={SCALPER_HOURS.map((t) => [t, t])} value={tf} onPick={(t) => { setTf(t); onMenuClose?.(); }} />
              <div className="text-[17px] pt-6 pb-4">Day</div>
              <IntervalGrid items={SCALPER_DAYS} value={tf} onPick={(t) => { setTf(t); onMenuClose?.(); }} />
            </div>
          </div>
        </Sheet>
      )}
      <Sheet open={plusAt != null} onClose={() => setPlusAt(null)} label="Order from chart">
        {plusAt != null && (
          <div className="px-5 lg:px-6 pt-3 pb-[calc(20px+env(safe-area-inset-bottom))]">
            <div className="rounded-2xl border border-line overflow-hidden">
              {[...(plusActions?.(plusAt) ?? []),
                { key: "line", label: `Draw horizontal line @ ${plusAt.toFixed(2)}`,
                  onClick: () => saveDrawings([...drawings, { kind: "hline", price: plusAt }]) } as PlusAction,
              ].map((a) => (
                <button key={a.key} className="w-full flex items-center gap-3 px-4 py-4 border-b border-line last:border-b-0 text-left text-[16px] active:bg-soft"
                        onClick={() => { setPlusAt(null); if (a.key !== "line") setFull(false); a.onClick(); }}>
                  {a.badge ? <span className={`h-7 w-7 shrink-0 grid place-items-center rounded-md text-[13px] font-semibold ${a.badge === "B" ? "bg-buybg text-buy" : "bg-sellbg text-sell"}`}>{a.badge}</span>
                    : <Minus size={22} className="shrink-0 w-7" />}
                  <span className="flex-1 min-w-0 truncate">{a.label}</span>
                  <ChevronRight size={18} className="text-muted shrink-0" />
                </button>
              ))}
            </div>
          </div>
        )}
      </Sheet>
      <Sheet open={sheet === "range"} onClose={() => setSheet(null)} label="Range">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Range</SheetTitle>
          {RANGES.map(([k, , label, , tf]) => (
            <PickRow key={k} label={label} on={prefs.range === k} onClick={() => { set({ range: k }); setTf(tf); setSheet(null); }} />
          ))}
        </div>
      </Sheet>
      <Sheet open={sheet === "interval"} onClose={() => setSheet(null)} label="Interval">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Interval</SheetTitle>
          {INTERVALS.map(([k, , label]) => (
            <PickRow key={k} label={label} on={tf === k} onClick={() => { setTf(k); setSheet(null); }} />
          ))}
        </div>
      </Sheet>
      <Sheet open={sheet === "indicators"} onClose={() => setSheet(null)} label="Indicators">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Indicators</SheetTitle>
          <SwitchRow label="RSI" sub="RSI 14 in a pane under the chart — 60 strong / 40 weak, with divergence lines" on={prefs.rsi} onChange={(v) => set({ rsi: v })} />
          <SwitchRow label="Moving average" sub="Simple MA 20 of closes" on={prefs.ma} onChange={(v) => set({ ma: v })} />
          <SwitchRow label="Bollinger bands" sub="20, 2" on={prefs.bb} onChange={(v) => set({ bb: v })} />
        </div>
      </Sheet>
      <Sheet open={sheet === "drawing"} onClose={() => setSheet(null)} label="Drawing">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Drawing</SheetTitle>
          <button onClick={() => pickDraw("hline")} className="row-hl w-full flex items-center gap-3 py-4 border-b border-line text-[16px] lg:text-[17px] active:bg-soft">
            <Minus size={20} /> Horizontal line
          </button>
          <button onClick={() => pickDraw("trend")} className="row-hl w-full flex items-center gap-3 py-4 border-b border-line text-[16px] lg:text-[17px] active:bg-soft">
            <TrendingUp size={20} /> Trend line
          </button>
          {drawings.map((d, i) => (
            <div key={i} className="flex items-center gap-3 py-3 border-b border-line text-[15px] lg:text-[16px]">
              {d.kind === "hline" ? <Minus size={18} /> : <TrendingUp size={18} />}
              <span className="flex-1">{d.kind === "hline" ? `Horizontal line @ ${d.price.toFixed(2)}` : "Trend line"}</span>
              <button aria-label="Delete this line" onClick={() => saveDrawings(drawings.filter((_, j) => j !== i))}
                      className="p-2 -m-2 rounded-full text-down active:bg-soft hover:bg-soft"><Trash2 size={18} /></button>
            </div>
          ))}
          <button disabled={!drawings.length} onClick={() => { saveDrawings([]); setSheet(null); }}
                  className="w-full flex items-center gap-3 py-4 text-[16px] lg:text-[17px] text-down disabled:text-faint active:bg-soft">
            <Trash2 size={20} /> Remove all drawings{drawings.length ? ` (${drawings.length})` : ""}
          </button>
        </div>
      </Sheet>
      <Sheet open={sheet === "settings"} onClose={() => setSheet(null)} label="Chart settings">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Settings</SheetTitle>
          <div className="flex items-center justify-between gap-4 py-4 border-b border-line">
            <span className="text-[16px] lg:text-[17px]">Chart type</span>
            <Segmented size="sm" tone="light" items={[["candles", "Candles"], ["line", "Line"]]} value={prefs.type} onChange={(v) => set({ type: v })} />
          </div>
          <SwitchRow label="Volume" on={prefs.volume} onChange={(v) => set({ volume: v })} />
          <SwitchRow label="Grid lines" on={prefs.grid} onChange={(v) => set({ grid: v })} />
        </div>
      </Sheet>
    </div>
  );
}
