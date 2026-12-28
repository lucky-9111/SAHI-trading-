import { useState, type FormEvent } from "react";
import { AppMark } from "../components/art";
import { useAuth } from "../contexts/AuthContext";
import { api } from "../services/api";

export default function LoginPage() {
  const { login, register } = useAuth();
  const [mode, setMode] = useState<"login" | "register" | "forgot">("login");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(""); setBusy(true);
    try {
      if (mode === "login") await login(email, password);
      else if (mode === "register") await register(email, name, password);
      else {
        await api("/api/auth/forgot-password", { method: "POST", json: { email, name, new_password: password } });
        await login(email, password);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-full flex flex-col justify-center px-6 py-10 lg:items-center">
      <form onSubmit={submit} className="w-full max-w-[400px] mx-auto space-y-5 animate-fade">
        <AppMark size={56} />
        <div>
          <h1 className="page-title">{mode === "login" ? "Welcome back" : mode === "register" ? "Create account" : "Set a new password"}</h1>
          <p className="text-[15px] lg:text-[16px] text-muted mt-2">{mode === "forgot" ? "Enter your email and the name you registered with, then choose a new password." : "SAHI Paper Trading · virtual money only, no real orders."}</p>
        </div>
        {mode !== "login" && <input className="input" placeholder={mode === "forgot" ? "Name (as registered)" : "Name"} value={name} onChange={(e) => setName(e.target.value)} required />}
        <input className="input" type="email" placeholder="Email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <input className="input" type="password" placeholder={mode === "forgot" ? "New password (min 8 characters)" : "Password (min 8 characters)"} minLength={8} autoComplete={mode === "login" ? "current-password" : "new-password"}
               value={password} onChange={(e) => setPassword(e.target.value)} required />
        {error && <div role="alert" className="text-[13px] lg:text-[14px] text-down">{error}</div>}
        <button className="btn-pill w-full" disabled={busy}>{busy ? "Please wait…" : mode === "login" ? "Log in" : mode === "register" ? "Create account" : "Set password & log in"}</button>
        {mode === "login" && (
          <button type="button" className="w-full -mt-2 text-[14px] lg:text-[15px] text-muted transition-colors hover:text-ink active:opacity-60"
                  onClick={() => { setMode("forgot"); setError(""); setPassword(""); }}>Forgot password?</button>
        )}
        <button type="button" className="w-full text-[14px] lg:text-[15px] text-muted transition-colors hover:text-ink active:opacity-60"
                onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(""); }}>
          {mode === "login" ? "New here? Create an account" : "Already registered? Log in"}
        </button>
      </form>
    </div>
  );
}
