import { Check, Pencil, Settings, TrendingUp, Minus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Segmented, Sheet, Switch } from "../components/ui";
import { useLiveTick } from "../utils/liveSocket";
import CandleChart, { type Candle, type Drawing, type DrawMode, type PriceLine } from "./CandleChart";
import { ChartSync } from "./chartUtils";
import RsiPane from "./RsiPane";
import { useCandles } from "./useCandles";

interface CandleResponse { candles: Candle[]; source: string; token?: string; exchange?: string; status: { state: string } }
const TF_SECONDS: Record<string, number> = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600 };

const INTERVALS: [string, string, string][] = [
  ["1m", "1m", "1 minute"], ["5m", "5m", "5 minutes"], ["15m", "15m", "15 minutes"], ["30m", "30m", "30 minutes"],
  ["1h", "1h", "1 hour"], ["1d", "1D", "1 day"], ["1w", "1W", "1 week"], ["1M", "1M", "1 month"],
];
// range -> (button text, sheet text, calendar days, interval it switches to)
const RANGES: [string, string, string, number, string][] = [
  ["1d", "1d", "1 day", 1, "5m"], ["5d", "5d", "5 days", 7, "15m"], ["1m", "1M", "1 month", 31, "1h"],
  ["3m", "3M", "3 months", 92, "1d"], ["6m", "6M", "6 months", 183, "1d"], ["1y", "1Y", "1 year", 366, "1d"], ["5y", "5Y", "5 years", 1827, "1w"],
];
const MA = { period: 20, color: "#f59e0b" };

interface Prefs { range: string; tf: string; rsi: boolean; ma: boolean; bb: boolean; type: "candles" | "line"; volume: boolean; grid: boolean; hiLo: boolean }
const DEFAULTS: Prefs = { range: "1d", tf: "5m", rsi: true, ma: false, bb: false, type: "candles", volume: true, grid: false, hiLo: true };
const PREFS_KEY = "sahi.chart.v1";

function loadPrefs(): Prefs {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") }; } catch { return DEFAULTS; }
}
function loadDrawings(key: string): Drawing[] {
  try { return JSON.parse(localStorage.getItem(key) ?? "[]"); } catch { return []; }
}

/** One of the five boxes under the chart: a value (or icon) over its name. */
function Tool({ top, label, onClick, on }: { top: ReactNode; label: string; onClick: () => void; on?: boolean }) {
  return (
    <button onClick={onClick}
            className={`min-w-0 h-[46px] lg:h-[52px] rounded-[12px] border flex flex-col items-center justify-center gap-[1px] px-1 press active:bg-soft ${on ? "border-ink" : "border-line"}`}>
      <span className="h-[18px] flex items-center text-[13.5px] lg:text-[14.5px] leading-none text-ink">{top}</span>
      <span className="text-[12.5px] lg:text-[13.5px] leading-tight text-ink truncate max-w-full">{label}</span>
    </button>
  );
}

function SheetTitle({ children }: { children: ReactNode }) {
  return <h2 className="font-serif text-[24px] lg:text-[28px] text-center pt-3 pb-3">{children}</h2>;
}
function PickRow({ label, on, onClick }: { label: string; on: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} className="w-full flex items-center justify-between py-4 border-b border-line last:border-0 text-[16px] lg:text-[17px] active:bg-soft">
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

export default function ChartView({ symbol, exchange, height = 300, lines, onLineDrag }: {
  symbol: string; exchange: string; height?: number; lines?: PriceLine[];
  onLineDrag?: (id: string, price: number) => Promise<boolean>;
}) {
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const set = (p: Partial<Prefs>) => setPrefs((old) => {
    const next = { ...old, ...p };
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* private mode */ }
    return next;
  });
  const [sheet, setSheet] = useState<"range" | "interval" | "indicators" | "drawing" | "settings" | null>(null);
  const [full, setFull] = useState(false);
  const [drawMode, setDrawMode] = useState<DrawMode>(null);
  const drawKey = `sahi.draw.${exchange}.${symbol}.${prefs.tf}`;
  const [drawings, setDrawings] = useState<Drawing[]>(() => loadDrawings(drawKey));
  useEffect(() => { setDrawings(loadDrawings(drawKey)); setDrawMode(null); }, [drawKey]);
  const saveDrawings = (d: Drawing[]) => {
    setDrawings(d);
    try { localStorage.setItem(drawKey, JSON.stringify(d)); } catch { /* private mode */ }
  };

  const { data, error, loading, retrying, reload } = useCandles<CandleResponse>(symbol, exchange, prefs.tf);
  const { tick, fresh } = useLiveTick(data?.exchange, data?.token);
  const live = fresh && tick ? tick.ltp : null;
  const sync = useMemo(() => new ChartSync(), []);
  const ma = useMemo(() => (prefs.ma ? [MA] : []), [prefs.ma]);
  const range = RANGES.find((r) => r[0] === prefs.range) ?? RANGES[0];
  const interval = INTERVALS.find((i) => i[0] === prefs.tf) ?? INTERVALS[1];

  // full screen: the page behind does not scroll, Esc leaves
  useEffect(() => {
    if (!full) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setFull(false);
    window.addEventListener("keydown", onKey);
    return () => { document.body.style.overflow = prev; window.removeEventListener("keydown", onKey); };
  }, [full]);
  const [vh, setVh] = useState(() => window.innerHeight);
  useEffect(() => {
    const on = () => setVh(window.innerHeight);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const rsiH = full ? 130 : 112;
  const chartH = full ? Math.max(240, vh - 56 - 62 - (prefs.rsi ? rsiH : 0)) : height;

  const candles = data?.candles;
  const has = !!candles && candles.length > 0;
  const pickDraw = (m: DrawMode) => { setDrawMode(m); setSheet(null); };
  const wrapRef = useRef<HTMLDivElement>(null);

  return (
    <div ref={wrapRef} className={full ? "fixed inset-0 z-[65] bg-white flex flex-col pt-safe" : ""}>
      {full && (
        <div className="h-14 shrink-0 flex items-center justify-between px-4 border-b border-line">
          <span className="text-[16px] font-medium truncate">{symbol} · {interval[1]}</span>
          <button aria-label="Close full screen" className="h-10 w-10 grid place-items-center rounded-full active:bg-soft" onClick={() => setFull(false)}><X size={22} /></button>
        </div>
      )}
      <div className="overflow-hidden lg:rounded-2xl">
        {loading && (
          <div className="skeleton mx-4 lg:mx-0 flex items-center justify-center" style={{ height: chartH }}>
            {retrying && <span className="text-[13px] text-muted">Angel One is busy, loading the chart again…</span>}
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
          <CandleChart key={`${symbol}:${prefs.tf}`} candles={candles} ma={ma} height={chartH} lines={lines} showBB={prefs.bb} live={live}
                       tfSeconds={TF_SECONDS[prefs.tf]} onLineDrag={onLineDrag} type={prefs.type} showVolume={prefs.volume} grid={prefs.grid}
                       hiLo={prefs.hiLo} rangeDays={range[3]} sync={sync}
                       drawMode={drawMode} drawings={drawings} onDraw={(d) => { saveDrawings([...drawings, d]); setDrawMode(null); }}
                       fullscreen={full} onFullscreen={() => setFull(!full)} />
        )}
      </div>

      {drawMode && (
        <div className="mx-4 lg:mx-0 mt-2 flex items-center justify-between gap-3 rounded-xl bg-soft px-3.5 py-2 text-[13.5px] lg:text-[14.5px] animate-fade">
          <span>{drawMode === "hline" ? "Tap the chart to place a horizontal line" : "Tap two points on the chart for the trend line"}</span>
          <button className="font-medium underline underline-offset-2" onClick={() => setDrawMode(null)}>Cancel</button>
        </div>
      )}

      <div className="grid grid-cols-5 gap-2 lg:gap-2.5 px-4 lg:px-0 pt-4 pb-3">
        <Tool top={range[1]} label="Range" onClick={() => setSheet("range")} />
        <Tool top={interval[1]} label="Interval" onClick={() => setSheet("interval")} />
        <Tool top={<span className="font-serif italic text-[15px] lg:text-[16px]">fx</span>} label="Indicators" onClick={() => setSheet("indicators")} />
        <Tool top={<Pencil size={16} strokeWidth={1.7} />} label="Drawing" on={!!drawMode} onClick={() => setSheet("drawing")} />
        <Tool top={<Settings size={17} strokeWidth={1.7} />} label="Settings" onClick={() => setSheet("settings")} />
      </div>

      {has && prefs.rsi && (
        <div className="border-t border-line">
          <RsiPane key={`${symbol}:${prefs.tf}`} candles={candles} live={live} tfSeconds={TF_SECONDS[prefs.tf]} sync={sync} height={rsiH} />
        </div>
      )}

      <Sheet open={sheet === "range"} onClose={() => setSheet(null)} label="Range">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Range</SheetTitle>
          {RANGES.map(([k, , label, , tf]) => (
            <PickRow key={k} label={label} on={prefs.range === k} onClick={() => { set({ range: k, tf }); setSheet(null); }} />
          ))}
        </div>
      </Sheet>
      <Sheet open={sheet === "interval"} onClose={() => setSheet(null)} label="Interval">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Interval</SheetTitle>
          {INTERVALS.map(([k, , label]) => (
            <PickRow key={k} label={label} on={prefs.tf === k} onClick={() => { set({ tf: k }); setSheet(null); }} />
          ))}
        </div>
      </Sheet>
      <Sheet open={sheet === "indicators"} onClose={() => setSheet(null)} label="Indicators">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Indicators</SheetTitle>
          <SwitchRow label="RSI Divergence Indicator" sub="RSI 14 in a pane under the chart, with divergence lines" on={prefs.rsi} onChange={(v) => set({ rsi: v })} />
          <SwitchRow label="Moving average" sub="Simple MA 20 of closes" on={prefs.ma} onChange={(v) => set({ ma: v })} />
          <SwitchRow label="Bollinger bands" sub="20, 2" on={prefs.bb} onChange={(v) => set({ bb: v })} />
        </div>
      </Sheet>
      <Sheet open={sheet === "drawing"} onClose={() => setSheet(null)} label="Drawing">
        <div className="px-5 lg:px-6 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <SheetTitle>Drawing</SheetTitle>
          <button onClick={() => pickDraw("hline")} className="w-full flex items-center gap-3 py-4 border-b border-line text-[16px] lg:text-[17px] active:bg-soft">
            <Minus size={20} /> Horizontal line
          </button>
          <button onClick={() => pickDraw("trend")} className="w-full flex items-center gap-3 py-4 border-b border-line text-[16px] lg:text-[17px] active:bg-soft">
            <TrendingUp size={20} /> Trend line
          </button>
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
          <SwitchRow label="High / low labels" sub="Highest and lowest price on screen" on={prefs.hiLo} onChange={(v) => set({ hiLo: v })} />
          <SwitchRow label="Grid lines" on={prefs.grid} onChange={(v) => set({ grid: v })} />
        </div>
      </Sheet>
    </div>
  );
}
