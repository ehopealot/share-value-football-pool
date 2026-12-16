import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router";
import { acquireTurnstileToken, api, ApiError, onSessionInvalidated, TurnstileClientError } from "../api";
import type { PoolType } from "../../contracts/commands";
import { Layout } from "../components/Layout";
import { ErrorSummary, StateNotice } from "../components/Status";

export function NewPoolPage() {
  const nav = useNavigate(); const turnstileTarget = useRef<HTMLDivElement>(null); const [authorized, setAuthorized] = useState<boolean>(); const [error, setError] = useState(""); const [pending, setPending] = useState(false); const commandId = useRef(crypto.randomUUID());
  const [survivorEnabled, setSurvivorEnabled] = useState(false);
  const [format, setFormat] = useState<PoolType>("share");
  useEffect(() => {
    let current = true;
    const unsubscribe = onSessionInvalidated(() => { current = false; setAuthorized(false); setSurvivorEnabled(false); });
    void (async () => {
      const { user } = await api.session();
      if (!current) return;
      if (!user) { nav(`/login?next=${encodeURIComponent("/pools/new")}`, { replace: true }); return; }
      // A missing or unavailable capability keeps the legacy Share form usable.
      const options = await api.poolCreationOptions().catch(() => undefined);
      if (current) { setSurvivorEnabled(options?.poolTypes.includes("survivor") === true); setAuthorized(true); }
    })().catch(() => { if (current) setAuthorized(false); });
    return () => { current = false; unsubscribe(); };
  }, [nav]);
  const resetCommand = () => { commandId.current = crypto.randomUUID(); };
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); setPending(true); setError(""); const data = new FormData(e.currentTarget);
    try {
      const result = await api.createPool({ poolName: String(data.get("poolName")), slug: String(data.get("slug")).toLowerCase(), password: String(data.get("password")), ...(survivorEnabled && format === "survivor" ? { poolType: format } : {}), idempotencyKey: commandId.current, turnstileToken: await acquireTurnstileToken(turnstileTarget.current) });
      resetCommand(); nav(`/p/${result.slug}`);
    } catch (error) {
      if (error instanceof ApiError && error.code === "POOL_FORMAT_DISABLED") setError("New NFL Survivor pools are not available. Reload this page to check the available formats.");
      else if (error instanceof ApiError && error.code === "POOL_INITIALIZING") setError("Your pool isn’t ready yet. Wait a minute, then select Create pool again without changing the details.");
      else setError(error instanceof TurnstileClientError || error instanceof ApiError && error.code === "TURNSTILE_REJECTED" ? "Pool creation is unavailable until the anti-abuse check succeeds. Check your connection and try again." : "We could not create that pool. Keep the details and try again.");
    } finally { setPending(false); }
  };
  if (authorized === undefined) return <Layout><p role="status">Loading account…</p></Layout>;
  if (!authorized) return <Layout><StateNotice title="Account unavailable"><p>Log in to create a pool.</p></StateNotice></Layout>;
  return <Layout><h1>Create a pool</h1><p>Choose a private name, web address, and join password.</p><ErrorSummary message={error}/><form onSubmit={submit} aria-busy={pending}>{survivorEnabled && <p><label>Pool format<select value={format} disabled={pending} onChange={(e) => { setFormat(e.target.value === "survivor" ? "survivor" : "share"); resetCommand(); setError(""); }}><option value="share">Share</option><option value="survivor">NFL Survivor</option></select></label></p>}<p>{format === "survivor" ? "Pick one outright NFL winner each week. The pool format can’t be changed after creation." : "Share members start with zero shares."}</p><p><label>Pool name<br/><input name="poolName" maxLength={100} required disabled={pending} onChange={resetCommand}/></label></p><p><label>Pool web address<br/><input name="slug" pattern="[a-zA-Z0-9-]{3,64}" required aria-describedby="slug-help" disabled={pending} onChange={resetCommand}/></label> <span id="slug-help">Use letters, numbers, and hyphens.</span></p><p><label>Join password<br/><input name="password" type="password" minLength={8} required autoComplete="new-password" disabled={pending} onChange={resetCommand}/></label></p><div ref={turnstileTarget}/><button className="primary-action" disabled={pending}>{pending ? "Creating pool…" : "Create pool"}</button></form></Layout>;
}
