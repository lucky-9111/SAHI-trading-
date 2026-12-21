import { Check, Copy, KeyRound, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { BackBar, PageTitle, Segmented, Sheet } from "../components/ui";
import { useAuth } from "../contexts/AuthContext";
import { api } from "../services/api";

interface ApiKey {
  id: number; name: string; scope: "read" | "trade"; prefix: string; account_id: number | null; account_name: string | null;
  created_at: string; last_used_at: string | null; last_ip: string | null;
}
interface KeyList { keys: ApiKey[]; max_keys: number; rate_per_second: number }
type Created = ApiKey & { api_key: string };

const when = (t: string | null) => (t ? new Date(t.endsWith("Z") || t.includes("+") ? t : t + "Z").toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "never");

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard blocked: the key stays selectable */ }
  };
  return (
    <button type="button" onClick={copy} className="inline-flex items-center gap-1.5 rounded-full bg-panel2 px-3.5 py-1.5 text-[13.5px] press">
      {done ? <Check size={15} /> : <Copy size={15} />}{done ? "Copied" : label}
    </button>
  );
}

/** Register API apps: personal API keys an algo / script uses to read market data and place paper orders (docs: /api-docs.html). */
export default function ApiKeysPage() {
  const { accounts, user } = useAuth();
  const [list, setList] = useState<KeyList | null>(null);
  const [name, setName] = useState("My algo");
  const [scope, setScope] = useState<"trade" | "read">("trade");
  const [account, setAccount] = useState<string>("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);

  const load = useCallback(() => api<KeyList>("/api/keys").then(setList).catch((e) => setError((e as Error).message)), []);
  useEffect(() => { load(); }, [load]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(""); setBusy(true);
    try {
      const k = await api<Created>("/api/keys", { method: "POST", json: { name, scope, account_id: account ? Number(account) : null } });
      setCreated(k);
      setName("My algo");
      await load();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  const revoke = async () => {
    if (!revoking) return;
    try { await api(`/api/keys/${revoking.id}`, { method: "DELETE" }); setRevoking(null); await load(); }
    catch (err) { setError((err as Error).message); setRevoking(null); }
  };

  const base = `${window.location.origin}/api`;
  if (user?.read_only) return <div className="p-6 text-muted">API keys are not available while viewing as another user.</div>;
  return (
    <div className="lg:max-w-[720px] lg:mx-auto pb-10">
      <div className="lg:hidden"><BackBar /></div>
      <PageTitle right={<a href="/api-docs.html" target="_blank" rel="noreferrer" className="text-[14px] text-accent underline">API docs</a>}>API apps</PageTitle>
      <div className="px-4 lg:px-0 space-y-6">
        <p className="text-[14px] lg:text-[15px] text-muted leading-relaxed">
          Register an app to get an API key. Your algo sends it as the <code className="font-mono">X-API-Key</code> header to read prices, candles
          and option chains, and to place paper orders on your virtual portfolios. A key cannot change your password, funds or risk settings.{" "}
          <a href="/api-docs.html" target="_blank" rel="noreferrer" className="text-accent underline">Read the API docs</a>.
        </p>

        <form onSubmit={submit} className="card p-5 space-y-4">
          <h2 className="text-[16.5px] lg:text-[19px]">Register a new app</h2>
          <label className="block text-[13px] lg:text-[14px] text-muted">App name
            <input className="input mt-1.5" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} required />
          </label>
          <div className="text-[13px] lg:text-[14px] text-muted">Permission
            <Segmented<"trade" | "read"> className="mt-1.5" label="Permission" value={scope} onChange={setScope}
                                         items={[["trade", "Trade (orders + data)"], ["read", "Read only"]]} />
          </div>
          <label className="block text-[13px] lg:text-[14px] text-muted">Portfolio
            <select className="input mt-1.5" value={account} onChange={(e) => setAccount(e.target.value)}>
              <option value="">All my portfolios</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>Only “{a.name}”</option>)}
            </select>
          </label>
          {error && <div role="alert" className="text-[13px] lg:text-[14px] text-down">{error}</div>}
          <button className="btn-primary w-full py-3.5 text-[15px] lg:text-[16px]" disabled={busy || !name.trim()}>{busy ? "Registering…" : "Register app & create key"}</button>
        </form>

        <div>
          <div className="text-[15px] lg:text-[16px] text-muted mb-2 px-1">
            Your apps {list && <span className="text-faint">· {list.keys.length} of {list.max_keys} · up to {list.rate_per_second} requests/second each</span>}
          </div>
          <div className="card overflow-hidden divide-y divide-line">
            {list && list.keys.length === 0 && <div className="px-5 py-6 text-[14px] text-muted">No apps registered yet.</div>}
            {list?.keys.map((k) => (
              <div key={k.id} className="flex items-start gap-4 px-5 py-4">
                <KeyRound size={22} strokeWidth={1.6} className="mt-0.5 shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-[16px] flex items-center gap-2 flex-wrap">{k.name}
                    <span className={`text-[11.5px] rounded-full px-2 py-0.5 ${k.scope === "trade" ? "bg-buybg text-buy" : "bg-panel2 text-muted"}`}>{k.scope === "trade" ? "Trade" : "Read only"}</span>
                  </div>
                  <div className="text-[13px] text-muted mt-0.5 font-mono">{k.prefix}</div>
                  <div className="text-[12.5px] text-faint mt-1">
                    {k.account_name ? `Only “${k.account_name}”` : "All portfolios"} · created {when(k.created_at)} · last used {when(k.last_used_at)}{k.last_ip ? ` from ${k.last_ip}` : ""}
                  </div>
                </div>
                <button aria-label={`Revoke ${k.name}`} onClick={() => setRevoking(k)} className="h-9 w-9 grid place-items-center rounded-full text-sell hover:bg-soft"><Trash2 size={18} /></button>
              </div>))}
          </div>
        </div>

        <div className="card p-5 space-y-2">
          <h2 className="text-[16px]">Quick start</h2>
          <div className="text-[13px] text-muted">Base URL</div>
          <div className="flex items-center gap-2"><code className="font-mono text-[13px] break-all flex-1">{base}</code><CopyButton text={base} /></div>
          <pre className="font-mono text-[12px] bg-panel2 rounded-xl p-3 overflow-x-auto whitespace-pre">{`curl -H "X-API-Key: sahi_…" ${base}/market/quote/RELIANCE`}</pre>
        </div>
      </div>

      <Sheet open={!!created} onClose={() => setCreated(null)} label="Your new API key">
        {created && (
          <div className="px-6 pb-7 pt-3 space-y-4">
            <h2 className="text-[19px]">“{created.name}” registered</h2>
            <p className="text-[14px] text-down">Copy this key now. For your safety it is shown only once; if you lose it, revoke it and register again.</p>
            <div className="rounded-xl bg-panel2 p-3 font-mono text-[13px] break-all select-all">{created.api_key}</div>
            <div className="flex gap-2"><CopyButton text={created.api_key} label="Copy key" /></div>
            <p className="text-[13px] text-muted">Send it as the header <code className="font-mono">X-API-Key</code>. Keep it out of code you share or commit.</p>
            <button className="btn-primary w-full py-3" onClick={() => setCreated(null)}>I have saved it</button>
          </div>)}
      </Sheet>

      <Sheet open={!!revoking} onClose={() => setRevoking(null)} label="Revoke API key">
        {revoking && (
          <div className="px-6 pb-7 pt-3 space-y-4">
            <h2 className="text-[19px]">Revoke “{revoking.name}”?</h2>
            <p className="text-[14px] text-muted">Any algo using this key stops working right away. Its orders and positions stay as they are.</p>
            <div className="flex gap-3">
              <button className="flex-1 rounded-full bg-panel2 py-3" onClick={() => setRevoking(null)}>Cancel</button>
              <button className="flex-1 rounded-full bg-sell text-white py-3" onClick={revoke}>Revoke</button>
            </div>
          </div>)}
      </Sheet>
    </div>
  );
}
