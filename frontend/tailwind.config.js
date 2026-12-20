/** @type {import('tailwindcss').Config} */
export default {
  // hover styles only where a pointer can really hover: on a phone a tapped row never stays highlighted
  future: { hoverOnlyWhenSupported: true },
  // dark theme: the "dark" class on <html> (src/theme.ts)
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      // Desktop chrome (sidebar + top bar) starts only on real laptops/monitors. Tablets — including an iPad in
      // landscape (up to 1366 px) — keep the clean single-column mobile layout with the bottom nav. sm/md keep
      // their Tailwind defaults (640 / 768).
      screens: { lg: "1400px", xl: "1600px", "2xl": "1800px" },
      // every colour is a CSS variable (styles/index.css) so the dark theme can swap the whole palette
      colors: {
        bg: "rgb(var(--c-bg) / <alpha-value>)",
        ink: "rgb(var(--c-ink) / <alpha-value>)",  // main text, active pills
        soft: "rgb(var(--c-soft) / <alpha-value>)",  // info strips, page background on desktop
        panel: "rgb(var(--c-panel) / <alpha-value>)",
        pop: "rgb(var(--c-pop) / <alpha-value>)",  // floating menus and tooltips (a step lighter in dark)
        panel2: "rgb(var(--c-panel2) / <alpha-value>)",  // segmented-control track, round grey buttons
        line: "rgb(var(--c-line) / <alpha-value>)",  // hairlines, card borders
        muted: "rgb(var(--c-muted) / <alpha-value>)",  // secondary text
        faint: "rgb(var(--c-faint) / <alpha-value>)",  // disabled segment text
        up: "rgb(var(--c-up) / <alpha-value>)",  // positive change text
        down: "rgb(var(--c-down) / <alpha-value>)",  // negative change text
        buy: "rgb(var(--c-buy) / <alpha-value>)",  // Buy button
        sell: "rgb(var(--c-sell) / <alpha-value>)",  // Sell button
        buybg: "rgb(var(--c-buybg) / <alpha-value>)",
        sellbg: "rgb(var(--c-sellbg) / <alpha-value>)",
        peach: "rgb(var(--c-peach) / <alpha-value>)",  // bottom info banner
        brand: "rgb(var(--c-brand) / <alpha-value>)",  // magenta accent
        accent: "rgb(var(--c-accent) / <alpha-value>)",
        onink: "rgb(var(--c-onink) / <alpha-value>)",  // text on an ink (black / in dark mode white) button
        inkhi: "rgb(var(--c-inkhi) / <alpha-value>)",  // hover on an ink button
      },
      fontFamily: {
        sans: ["Figtree", "Inter", "system-ui", "Segoe UI", "Roboto", "sans-serif"],
        serif: ["'Source Serif 4'", "Georgia", "serif"],
      },
      borderRadius: { card: "20px" },
      boxShadow: {
        card: "0 1px 2px rgba(0,0,0,.03)",
        float: "0 6px 24px rgba(0,0,0,.12)",
        sheet: "0 -8px 32px rgba(0,0,0,.12)",
      },
      keyframes: {
        fade: { from: { opacity: "0", transform: "translateY(6px)" }, to: { opacity: "1", transform: "none" } },
        sheet: { from: { transform: "translateY(100%)" }, to: { transform: "translateY(0)" } },
        backdrop: { from: { opacity: "0" }, to: { opacity: "1" } },
        shimmer: { "0%": { backgroundPosition: "-200% 0" }, "100%": { backgroundPosition: "200% 0" } },
        flashUp: { "0%": { backgroundColor: "rgba(26,154,107,.18)" }, "100%": { backgroundColor: "transparent" } },
        flashDown: { "0%": { backgroundColor: "rgba(211,58,58,.16)" }, "100%": { backgroundColor: "transparent" } },
      },
      animation: {
        fade: "fade .28s cubic-bezier(.2,.8,.2,1) backwards",
        sheet: "sheet .32s cubic-bezier(.2,.9,.25,1) backwards",
        backdrop: "backdrop .25s ease backwards",
        shimmer: "shimmer 1.4s linear infinite",
        flashUp: "flashUp .9s ease-out",
        flashDown: "flashDown .9s ease-out",
      },
    },
  },
  plugins: [],
};
