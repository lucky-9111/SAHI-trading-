import { Sparkles } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Sheet } from "./ui";

/** "What's new" popup: shown once per browser after an update that adds something worth knowing. Add a new release at the top
 *  (with a new id) and every user sees it once, after the app reloads into the new version. */
export const RELEASES: { id: string; date: string; items: { title: string; text: string; to?: string }[] }[] = [
  {
    id: "2026-12-21-api",
    date: "21 Dec 2026",
    items: [
      { title: "API apps for your algos", text: "Register an app in Profile → API apps to get an API key: prices, candles, option chain and paper orders from your own code.", to: "/api-keys" },
      { title: "Order from the chart", text: "Tap ⊕ next to the price on a chart: buy or sell at that price (trigger / limit) or draw a line." },
      { title: "Chart for any option strike", text: "In the option chain, open a call or put and tap Chart." },
      { title: "Order sheet closes after a buy", text: "Once your order is placed the sheet closes and a confirmation shows." },
      { title: "Stop-loss always exits", text: "A stop-loss now closes the position even when the loss is bigger than the cash left." },
    ],
  },
];
const KEY = "agt_whats_new_seen";

export default function WhatsNew() {
  const latest = RELEASES[0];
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(KEY) !== latest.id; } catch { return false; }
  });
  const close = () => {
    setOpen(false);
    try { localStorage.setItem(KEY, latest.id); } catch { /* private mode: it may show again */ }
  };
  return (
    <Sheet open={open} onClose={close} label="What's new">
      <div className="px-6 pb-7 pt-3">
        <div className="flex items-center gap-2.5"><Sparkles size={22} className="text-brand" /><h2 className="text-[20px]">What’s new</h2></div>
        <div className="text-[13px] text-muted mt-0.5">Updated {latest.date}</div>
        <ul className="mt-5 space-y-4">
          {latest.items.map((it) => (
            <li key={it.title} className="flex gap-3">
              <span className="mt-[7px] h-2 w-2 rounded-full bg-up shrink-0" />
              <div className="min-w-0">
                <div className="text-[15.5px]">{it.to ? <Link to={it.to} onClick={close} className="underline underline-offset-2">{it.title}</Link> : it.title}</div>
                <div className="text-[13.5px] text-muted leading-snug mt-0.5">{it.text}</div>
              </div>
            </li>))}
        </ul>
        <button className="btn-primary w-full py-3 mt-6" onClick={close}>Got it</button>
      </div>
    </Sheet>
  );
}
