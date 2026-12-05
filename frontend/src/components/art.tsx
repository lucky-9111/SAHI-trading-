/** Hand-drawn style line art, nav icons, the app mark and commodity icons. All original SVG. */
import type { SVGProps } from "react";

const sketch = { fill: "none", stroke: "currentColor", strokeWidth: 2.2, strokeLinejoin: "round" as const, strokeLinecap: "round" as const };

function Hatch({ id }: { id: string }) {
  return (
    <pattern id={id} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="7" stroke="currentColor" strokeWidth="1.6" />
    </pattern>
  );
}

/** Open briefcase: the empty Portfolio. */
export function BriefcaseArt() {
  return (
    <svg viewBox="0 0 320 300" className="w-full h-auto text-[#4a4a4a] dark:text-[#bdbdbd]" aria-hidden>
      <defs><Hatch id="hb" /></defs>
      <g {...sketch}>
        <path d="M60 140 L180 108 L245 168 L125 205 Z" />
        <path d="M60 140 L55 210 L120 270 L125 205" />
        <path d="M125 205 L120 270 L240 236 L245 168" />
        <path d="M120 270 L240 236 L245 168 L125 205 Z" fill="url(#hb)" opacity=".9" />
        <path d="M180 108 L215 13 L285 75 L245 168" />
        <path d="M215 13 L225 18 L292 80 L285 75" />
        <path d="M225 18 L292 80 L250 172" fill="url(#hb)" />
        <path d="M85 160 L95 195 L110 210" strokeWidth="2" />
        <path d="M90 165 L100 158 L112 196 L104 203" strokeWidth="2" />
        <path d="M40 120 L70 115 M250 250 L285 245 M20 260 L30 250 M290 120 L300 100" strokeWidth="1.2" opacity=".6" />
      </g>
    </svg>
  );
}

/** Clipboard and pencil: the empty Orders page. */
export function ClipboardArt() {
  return (
    <svg viewBox="0 0 320 300" className="w-full h-auto text-[#4a4a4a] dark:text-[#bdbdbd]" aria-hidden>
      <defs><Hatch id="hc" /></defs>
      <g {...sketch}>
        <path d="M120 40 L270 75 L215 280 L65 245 Z" />
        <path d="M215 280 L65 245 L62 255 L212 292 Z" fill="url(#hc)" />
        <path d="M270 75 L280 80 L222 290 L215 280" fill="url(#hc)" />
        <path d="M135 58 L255 86 L208 262 L85 233 Z" />
        <path d="M170 35 L215 46 L208 70 L162 60 Z" />
        <circle cx="194" cy="38" r="8" />
        <path d="M200 230 Q205 205 230 205 Q215 220 200 230 Z" />
        <path d="M30 175 L150 110 L162 128 L42 192 Z" />
        <path d="M30 175 L15 190 L42 192" />
        <path d="M150 110 L165 100 L175 118 L162 128" />
        <path d="M25 160 L40 150 M285 60 L300 40 M60 270 L70 290" strokeWidth="1.2" opacity=".6" />
      </g>
    </svg>
  );
}

/** Magnifier over chart: generic "nothing here yet". */
export function ChartArt() {
  return (
    <svg viewBox="0 0 320 260" className="w-full h-auto text-[#4a4a4a] dark:text-[#bdbdbd]" aria-hidden>
      <defs><Hatch id="hd" /></defs>
      <g {...sketch}>
        <path d="M40 210 L280 210" />
        <path d="M60 210 L60 150 L90 150 L90 210" fill="url(#hd)" />
        <path d="M110 210 L110 110 L140 110 L140 210" />
        <path d="M160 210 L160 130 L190 130 L190 210" fill="url(#hd)" />
        <path d="M210 210 L210 70 L240 70 L240 210" />
        <path d="M50 120 L120 80 L170 100 L250 40" />
        <circle cx="235" cy="150" r="32" style={{ fill: "rgb(var(--c-panel))" }} />
        <path d="M258 173 L290 205" strokeWidth="5" />
      </g>
    </svg>
  );
}

/* ---------------------------------------------------------------- app mark (our own, not a copy) */
export function AppMark({ size = 40 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" aria-label="SAHI Trading">
      <rect x="2" y="2" width="36" height="36" rx="11" fill="#fff" stroke="#e4e4e4" />
      <path d="M11 25 L17 19 L21 22.5 L29 14" fill="none" stroke="#c2177a" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M24 14 L29 14 L29 19" fill="none" stroke="#c2177a" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/* ---------------------------------------------------------------- bottom-nav icons (outline / filled) */
type I = SVGProps<SVGSVGElement> & { active?: boolean };
/** the cut-out lines on a filled (active) icon: white on black, black on white in the dark theme */
const ON_INK = { stroke: "rgb(var(--c-onink))" };
const base = (p: I) => ({ width: 30, height: 30, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, ...p });

export function HomeIcon({ active, ...p }: I) {
  return (
    <svg {...base(p)}>
      <path d="M4.5 10.2c0-.9.4-1.7 1.1-2.2l5.2-4a2 2 0 0 1 2.4 0l5.2 4c.7.5 1.1 1.3 1.1 2.2v6.3a4 4 0 0 1-4 4h-7a4 4 0 0 1-4-4z" fill={active ? "currentColor" : "none"} />
      <path d="M9.3 14.6c1.5 1.4 3.9 1.4 5.4 0" style={active ? ON_INK : undefined} />
    </svg>
  );
}
export function WatchIcon({ active, ...p }: I) {
  return <svg {...base(p)}><path d="M7 3.5h10a1.5 1.5 0 0 1 1.5 1.5v15.2a.5.5 0 0 1-.8.4L12 16.8l-5.7 3.8a.5.5 0 0 1-.8-.4V5A1.5 1.5 0 0 1 7 3.5z" fill={active ? "currentColor" : "none"} /></svg>;
}
export function TradeIcon({ active, ...p }: I) {
  return (
    <svg {...base({ ...p, strokeWidth: active ? 2.2 : 1.6 })}>
      <path d="M13.5 4.5H19.5V10.5" /><path d="M19.5 4.5L12 12" /><path d="M10.5 19.5H4.5V13.5" /><path d="M4.5 19.5L9 15" /><path d="M14.5 9.5l-1 1" />
    </svg>
  );
}
export function OrdersIcon({ active, ...p }: I) {
  return (
    <svg {...base(p)}>
      <path d="M6 3.5h11.5v14H7.2A1.7 1.7 0 0 0 5.5 19.2V5A1.5 1.5 0 0 1 6 3.5z" fill={active ? "currentColor" : "none"} />
      <path d="M5.5 19.2c0 .9.8 1.3 1.7 1.3h10.3v-3" />
    </svg>
  );
}
export function PortfolioIcon({ active, ...p }: I) {
  return (
    <svg {...base(p)}>
      <rect x="3.5" y="7" width="17" height="12.5" rx="2.5" fill={active ? "currentColor" : "none"} />
      <path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7" />
      <path d="M3.5 12.5h17" style={active ? ON_INK : undefined} /><path d="M10.5 12.5v1.5h3v-1.5" style={active ? ON_INK : undefined} />
    </svg>
  );
}

/* ---------------------------------------------------------------- commodity icons */
// Small 3D-looking pictures, like the SAHI app's commodity icons: a ribbed red oil barrel, a gold cube, a blue flame on a gas burner, a
// silver coin, gold petals, a copper coil, a folded aluminium channel, a zinc washer, a lightning bolt. A "Mini" contract adds a small
// copy at the top right, "Micro" four small ones in a diamond. Gradient ids are shared: every icon defines the same ones.
const GRAD = (
  <defs>
    <linearGradient id="ci-barrel" x1="0" x2="1"><stop offset="0" stopColor="#6e0b0e" /><stop offset=".22" stopColor="#b8232a" /><stop offset=".42" stopColor="#d63a3f" /><stop offset=".7" stopColor="#a51d24" /><stop offset="1" stopColor="#5e080b" /></linearGradient>
    <linearGradient id="ci-rib" x1="0" x2="1"><stop offset="0" stopColor="#4e0608" /><stop offset=".4" stopColor="#e05a5e" /><stop offset="1" stopColor="#4e0608" /></linearGradient>
    <linearGradient id="ci-gold-front" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#f8cf4a" /><stop offset=".6" stopColor="#e3ab1f" /><stop offset="1" stopColor="#c98f0e" /></linearGradient>
    <linearGradient id="ci-gold-top" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#ffe9a0" /><stop offset="1" stopColor="#f7d462" /></linearGradient>
    <linearGradient id="ci-gold-side" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#c58c0c" /><stop offset="1" stopColor="#9a6a05" /></linearGradient>
    <radialGradient id="ci-coin" cx=".42" cy=".38" r=".7"><stop offset="0" stopColor="#f4f4f4" /><stop offset=".6" stopColor="#cfcfcf" /><stop offset="1" stopColor="#a8a8a8" /></radialGradient>
    <linearGradient id="ci-coin-rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#fafafa" /><stop offset=".5" stopColor="#a9a9a9" /><stop offset="1" stopColor="#6c6c6c" /></linearGradient>
    <linearGradient id="ci-flame" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#6cc0ff" /><stop offset=".5" stopColor="#1f7fff" /><stop offset="1" stopColor="#0a3fc4" /></linearGradient>
    <linearGradient id="ci-flame-in" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#e8f6ff" /><stop offset="1" stopColor="#7dc4ff" /></linearGradient>
    <linearGradient id="ci-burner" x1="0" x2="1"><stop offset="0" stopColor="#4b4b4b" /><stop offset=".3" stopColor="#d4d4d4" /><stop offset=".6" stopColor="#8c8c8c" /><stop offset="1" stopColor="#3f3f3f" /></linearGradient>
    <linearGradient id="ci-petal" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#ffe68a" /><stop offset=".55" stopColor="#efb21c" /><stop offset="1" stopColor="#b77c08" /></linearGradient>
    <linearGradient id="ci-copper" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#f6a675" /><stop offset=".45" stopColor="#d9783f" /><stop offset="1" stopColor="#a4481c" /></linearGradient>
    <linearGradient id="ci-steel" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#f3f3f3" /><stop offset=".55" stopColor="#bdbdbd" /><stop offset="1" stopColor="#868686" /></linearGradient>
    <linearGradient id="ci-steel-dk" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#a6a6a6" /><stop offset="1" stopColor="#6b6b6b" /></linearGradient>
    <linearGradient id="ci-bolt" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#86ccff" /><stop offset=".5" stopColor="#2a8cf5" /><stop offset="1" stopColor="#0d50c4" /></linearGradient>
  </defs>
);

/** One shape drawn in a 48 x 48 box (scale and move it with a transform). */
function Shape({ kind }: { kind: string }) {
  switch (kind) {
    case "barrel":
      return (
        <g>
          <path d="M11.5 8.5h25v31.2c0 2.3-5.6 4.1-12.5 4.1s-12.5-1.8-12.5-4.1z" fill="url(#ci-barrel)" />
          {[16.5, 25.5, 34.5].map((yy) => <path key={yy} d={`M11.5 ${yy}c0 2 5.6 3.6 12.5 3.6s12.5-1.6 12.5-3.6`} fill="none" stroke="url(#ci-rib)" strokeWidth="1.3" />)}
          <ellipse cx="24" cy="8.5" rx="12.5" ry="3.6" fill="#c9393e" />
          <ellipse cx="24" cy="8.7" rx="10.6" ry="2.7" fill="#8e1418" />
        </g>
      );
    case "cube":
      return (
        <g>
          <path d="M8 16h25v25H8z" fill="url(#ci-gold-front)" />
          <path d="M8 16l7-6.5h25L33 16z" fill="url(#ci-gold-top)" />
          <path d="M33 16l7-6.5v25L33 41z" fill="url(#ci-gold-side)" />
        </g>
      );
    case "coin":
      return (
        <g>
          <ellipse cx="25.5" cy="24.5" rx="16" ry="17" fill="#8a8a8a" />
          <ellipse cx="23.5" cy="24" rx="16" ry="17" fill="url(#ci-coin-rim)" />
          <ellipse cx="23.5" cy="24" rx="13" ry="14" fill="url(#ci-coin)" stroke="#8f8f8f" strokeWidth=".9" />
          <ellipse cx="23.5" cy="24" rx="11.2" ry="12.2" fill="none" stroke="#b9b9b9" strokeWidth=".7" />
        </g>
      );
    case "flame":
      return (
        <g>
          <ellipse cx="24" cy="40.5" rx="13" ry="5" fill="url(#ci-burner)" />
          <ellipse cx="24" cy="39.3" rx="10" ry="3.2" fill="#2b2f36" />
          <ellipse cx="24" cy="39" rx="8.2" ry="2.4" fill="none" stroke="#5fb4ff" strokeWidth="1.6" />
          {[-6, -2, 2, 6].map((dx) => <path key={dx} d={`M${24 + dx} 36.8v4.6`} stroke="#9aa0a8" strokeWidth=".7" />)}
          <path d="M25.5 2.5c.8 4.8 6.8 8.6 9.3 14.6 2.8 6.7.6 14.3-5.1 17.4-3.4 1.9-8.4 1.9-11.8 0-5.6-3.1-7.2-9.9-4.5-15.6 1.3-2.8 3.4-4.5 4.4-7.6 1 2.4 1.1 4.6.6 6.9 2.9-3 5.3-8.2 7.1-15.7z" fill="url(#ci-flame)" />
          <path d="M24.6 16.5c2.9 3.6 5.8 6.8 5.8 11.3a6.4 6.4 0 0 1-12.8 0c0-2.8 1.5-4.7 2.6-6.6.6 1.4.9 2.6.6 3.8 2-2.3 3.5-5.1 3.8-8.5z" fill="url(#ci-flame-in)" />
        </g>
      );
    case "petal":
      return (
        <g>
          <path d="M24 5c6 6.5 7.5 15.5 0 27-7.5-11.5-6-20.5 0-27z" fill="url(#ci-petal)" />
          <path d="M5.5 17.5c8.5-.5 15.5 4.5 18.5 14.5-11 .5-17-5.5-18.5-14.5z" fill="url(#ci-petal)" />
          <path d="M42.5 17.5c-8.5-.5-15.5 4.5-18.5 14.5 11 .5 17-5.5 18.5-14.5z" fill="url(#ci-petal)" />
          <path d="M11 33.5c6.5 5 19.5 5 26 0" fill="none" stroke="#c98d0c" strokeWidth="2.6" strokeLinecap="round" />
        </g>
      );
    case "coil":
      return (
        <g fill="none">
          <path d="M9.5 33.5c-2.5 1.8-4.6 2.4-6.5 2.3" stroke="url(#ci-copper)" strokeWidth="3.2" strokeLinecap="round" />
          {[[19.5, 12.5], [16.2, 10.2], [12.9, 7.9], [9.6, 5.6]].map(([rx, ry]) => (
            <g key={rx}>
              <ellipse cx="24" cy="26" rx={rx} ry={ry} stroke="#8a3a12" strokeWidth="3.6" />
              <ellipse cx="24" cy="26" rx={rx} ry={ry} stroke="url(#ci-copper)" strokeWidth="2.8" />
              <ellipse cx="24" cy="25.3" rx={rx} ry={ry} stroke="#ffd2ad" strokeWidth=".7" opacity=".8" />
            </g>
          ))}
        </g>
      );
    case "sheet":
      return (
        <g>
          <path d="M9 24.5 21 18.5v9L9 33.5z" fill="#7d7d7d" />
          <path d="M9 33.5h18l12-6H21z" fill="url(#ci-steel)" />
          <path d="M27 33.5l12-6v3l-12 6z" fill="#8e8e8e" />
          <path d="M5 21.5h22l12-6H17z" fill="url(#ci-steel)" />
          <path d="M27 21.5l12-6v3l-12 6z" fill="#9b9b9b" />
          <path d="M5 21.5h22v3H9v9h18v3H5z" fill="url(#ci-steel-dk)" />
          <path d="M5 21.5h22" stroke="#fafafa" strokeWidth=".8" />
        </g>
      );
    case "washer":
      return (
        <g>
          <path d="M5.5 23v6c0 6.3 8.3 11.4 18.5 11.4S42.5 35.3 42.5 29v-6" fill="url(#ci-steel-dk)" />
          <path fillRule="evenodd" d="M24 11.6c10.2 0 18.5 5.1 18.5 11.4S34.2 34.4 24 34.4 5.5 29.3 5.5 23 13.8 11.6 24 11.6zm0 6.6c-4.4 0-8 2.1-8 4.8s3.6 4.8 8 4.8 8-2.1 8-4.8-3.6-4.8-8-4.8z" fill="url(#ci-steel)" />
          <path d="M16 23c0-2.7 3.6-4.8 8-4.8s8 2.1 8 4.8v4.2c0-2.7-3.6-4.8-8-4.8s-8 2.1-8 4.8z" fill="#858585" />
          <path d="M5.5 23c0 6.3 8.3 11.4 18.5 11.4S42.5 29.3 42.5 23" fill="none" stroke="#d0d0d0" strokeWidth=".7" />
        </g>
      );
    case "bolt":
      return (
        <g>
          <path d="M30 4 12 27.5h11.5L19 45l3-1.5L41 19.5H29.5L33 5.5z" fill="#0d48b0" />
          <path d="M28 4 10 27h11.5L17 44l20-25.5H25.7z" fill="url(#ci-bolt)" />
        </g>
      );
    case "rebar":
      return (
        <g stroke="#666" strokeWidth="1">
          {[[13, 30], [24, 30], [35, 30], [18.5, 20], [29.5, 20]].map(([x, y]) => <circle key={`${x}${y}`} cx={x} cy={y} r="5.6" fill="url(#ci-steel)" />)}
        </g>
      );
    default:   // an ingot (nickel, lead...)
      return (
        <g>
          <path d="M9 30 15 19h18l6 11z" fill="url(#ci-steel)" />
          <path d="M9 30h30v6H9z" fill="#8f8f8f" />
          <path d="M15 19h18" stroke="#f5f5f5" strokeWidth="1.2" />
        </g>
      );
  }
}

function shapeOf(n: string): string {
  if (n.startsWith("CRUDE") || n.startsWith("BRCRUDE")) return "barrel";
  if (n === "GOLDPETAL") return "petal";
  if (n.startsWith("GOLD")) return "cube";
  if (n.startsWith("SILVER")) return "coin";
  if (n.startsWith("NATURALGAS") || n.startsWith("NATGAS")) return "flame";
  if (n.startsWith("COPPER")) return "coil";
  if (n.startsWith("ALUMIN")) return "sheet";
  if (n.startsWith("ZINC")) return "washer";
  if (n.startsWith("ELEC")) return "bolt";
  if (n.startsWith("STEEL")) return "rebar";
  return "ingot";
}

/** The commodity's picture: `name` is the MCX underlying (CRUDEOILM, GOLDM, SILVERMIC...), `size` its box in px. */
export function CommodityIcon({ name, size = 44, className = "" }: { name: string; size?: number; className?: string }) {
  const n = name.toUpperCase();
  const kind = shapeOf(n);
  const mini = ["CRUDEOILM", "GOLDM", "SILVERM", "NATGASMINI", "ZINCMINI", "ALUMINI", "LEADMINI", "COPPERM"].includes(n);
  const micro = n === "SILVERMIC" || n === "SILVER100";
  return (
    <svg viewBox="0 0 48 48" width={size} height={size} className={`shrink-0 ${className}`} aria-hidden>
      {GRAD}
      {micro ? (
        [[13.5, 1], [1, 13.5], [26, 13.5], [13.5, 26]].map(([x, y]) => <g key={`${x}${y}`} transform={`translate(${x} ${y}) scale(.44)`}><Shape kind={kind} /></g>)
      ) : mini ? (
        <>
          <g transform="translate(-4.5 7) scale(.9)"><Shape kind={kind} /></g>
          <g transform="translate(26.5 -2) scale(.46)"><Shape kind={kind} /></g>
        </>
      ) : <Shape kind={kind} />}
    </svg>
  );
}
