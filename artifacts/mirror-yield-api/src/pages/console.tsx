import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useHealthCheck,
  getHealthCheckQueryKey,
  useGetHealth,
  getGetHealthQueryKey,
  useRunSmokeTest,
  getRunSmokeTestQueryKey,
  useTriggerSmokeTest,
  useGetServerStatus,
  getGetServerStatusQueryKey,
} from "@workspace/api-client-react";
import type { SmokeTestResponse } from "@workspace/api-client-react";
import { Check, Copy, RefreshCw, Search, Zap, ShieldOff, ShieldCheck, AlertTriangle } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

type PingLog = { id: number; method: "GET" | "POST"; ms: number; ok: boolean; at: string; count?: number; error?: string };

function fmtUptime(s: number) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  return [d ? `${d}d` : "", h || d ? `${h}h` : "", `${m}m`, `${sec}s`].filter(Boolean).join(" ");
}

const METHOD_STYLE: Record<string, string> = {
  GET: "bg-[hsl(158_64%_38%/.12)] text-[hsl(158_64%_28%)]",
  POST: "bg-[hsl(226_71%_34%/.12)] text-primary",
  PUT: "bg-[hsl(40_96%_52%/.2)] text-[hsl(32_80%_30%)]",
  PATCH: "bg-[hsl(40_96%_52%/.2)] text-[hsl(32_80%_30%)]",
  DELETE: "bg-destructive/10 text-destructive",
};

function Dot({ state }: { state: "up" | "down" | "wait" }) {
  const c = state === "up" ? "bg-[hsl(158_64%_40%)]" : state === "down" ? "bg-destructive" : "bg-accent";
  return (
    <span className="relative inline-flex h-2.5 w-2.5">
      {state !== "wait" && <span className={cn("absolute inset-0 rounded-full pulse-ring", c)} />}
      <span className={cn("relative h-2.5 w-2.5 rounded-full", c)} />
    </span>
  );
}

function Panel({ title, kicker, children, className, right }: { title: string; kicker: string; children: React.ReactNode; className?: string; right?: React.ReactNode }) {
  return (
    <section className={cn("rounded-lg border border-card-border bg-card", className)}>
      <header className="flex items-center justify-between border-b border-card-border px-4 py-2.5">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-[10px] text-muted-foreground">{kicker}</span>
          <h2 className="text-sm font-bold tracking-tight">{title}</h2>
        </div>
        {right}
      </header>
      {children}
    </section>
  );
}

export default function Console() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const healthz = useHealthCheck({ query: { queryKey: getHealthCheckQueryKey(), refetchInterval: 15000 } });
  const health = useGetHealth({ query: { queryKey: getGetHealthQueryKey(), refetchInterval: 15000 } });
  const status = useGetServerStatus({ query: { queryKey: getGetServerStatusQueryKey(), refetchInterval: 10000 } });
  const smokeGet = useRunSmokeTest({ query: { queryKey: getRunSmokeTestQueryKey(), enabled: false } });
  const smokePost = useTriggerSmokeTest();

  const [log, setLog] = useState<PingLog[]>([]);
  const [last, setLast] = useState<SmokeTestResponse | null>(null);
  const [busy, setBusy] = useState<null | "GET" | "POST">(null);
  const [filter, setFilter] = useState("");
  const [group, setGroup] = useState("all");
  const [copied, setCopied] = useState<string | null>(null);

  const record = (method: "GET" | "POST", t0: number, res?: SmokeTestResponse, err?: unknown) => {
    const ms = Math.round(performance.now() - t0);
    if (res) setLast(res);
    setLog((l) => [{ id: Date.now() + Math.random(), method, ms, ok: !!res?.ok, at: res?.timestamp ?? new Date().toISOString(), count: res?.requestCount, error: err ? String((err as Error)?.message ?? err) : undefined }, ...l].slice(0, 12));
    qc.invalidateQueries({ queryKey: getGetServerStatusQueryKey() });
    if (method === "POST") qc.invalidateQueries({ queryKey: getRunSmokeTestQueryKey() });
    if (err) toast({ title: `${method} /api/smoke-test failed`, description: String((err as Error)?.message ?? err), variant: "destructive" });
  };

  const pingGet = async () => {
    setBusy("GET");
    const t0 = performance.now();
    const r = await smokeGet.refetch();
    record("GET", t0, r.data && !r.error ? r.data : undefined, r.error ?? undefined);
    setBusy(null);
  };
  const pingPost = () => {
    setBusy("POST");
    const t0 = performance.now();
    smokePost.mutate(undefined, {
      onSuccess: (d) => record("POST", t0, d),
      onError: (e) => record("POST", t0, undefined, e),
      onSettled: () => setBusy(null),
    });
  };

  const copy = async (path: string) => {
    const url = `${window.location.origin}${path}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(path);
      setTimeout(() => setCopied((c) => (c === path ? null : c)), 1400);
    } catch {
      toast({ title: "Clipboard unavailable", description: url });
    }
  };

  const s = status.data;
  const groups = useMemo(() => Array.from(new Set((s?.endpoints ?? []).map((e) => e.group))).sort(), [s?.endpoints]);
  const endpoints = useMemo(() => {
    const q = filter.toLowerCase().trim();
    return (s?.endpoints ?? []).filter((e) => (group === "all" || e.group === group) && (!q || `${e.method} ${e.path} ${e.description} ${e.group}`.toLowerCase().includes(q)));
  }, [s?.endpoints, filter, group]);

  const up = health.data?.ok && healthz.data?.status === "ok";
  const anyErr = health.isError || healthz.isError;
  const overall: "up" | "down" | "wait" = anyErr ? "down" : up ? "up" : health.data || healthz.data ? "down" : "wait";
  const avg = log.length ? Math.round(log.reduce((a, b) => a + b.ms, 0) / log.length) : null;

  const config = s
    ? [
        { k: "GITHUB_TOKEN", ok: s.githubTokenConfigured, note: s.githubTokenConfigured ? "Present" : "Missing -- portfolio/deposit writes will fail" },
        { k: "SESSION_SECRET", ok: s.sessionSecretConfigured, note: s.sessionSecretConfigured ? "Present" : "Missing -- auth sessions unsigned" },
        { k: "ADMIN_PASSCODE", ok: s.adminPasscodeConfigured, note: s.adminPasscodeConfigured ? "Present" : "Missing -- admin webhooks locked" },
      ]
    : [];

  return (
    <div className="min-h-[100dvh] grid-bg">
      <div className="bg-sidebar text-sidebar-foreground">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 md:px-6">
          <div className="flex items-center gap-3">
            <div className="grid h-8 w-8 place-items-center rounded bg-accent font-mono text-sm font-bold text-accent-foreground">MY</div>
            <div>
              <div className="text-[15px] font-extrabold leading-none tracking-tight">Mirror Yield <span className="text-sidebar-foreground/50">/ api console</span></div>
              <div className="mt-1 font-mono text-[10px] text-sidebar-foreground/55">{s ? `${s.githubOwner}/${s.githubRepo}` : "loading repo..."} -- node/express</div>
            </div>
          </div>
          <div className="flex items-center gap-2 rounded-full border border-sidebar-border bg-sidebar-accent px-3 py-1.5 font-mono text-xs" data-testid="status-overall">
            <Dot state={overall} />
            {overall === "up" ? "ALL SYSTEMS OPERATIONAL" : overall === "down" ? "SERVICE DEGRADED" : "CHECKING"}
          </div>
        </div>
      </div>

      <main className="mx-auto max-w-7xl space-y-4 px-4 py-5 md:px-6">
        {/* KPI strip */}
        <div className="grid grid-cols-2 overflow-hidden rounded-lg border border-card-border bg-card md:grid-cols-5">
          {[
            { l: "/api/healthz", v: healthz.data?.status ?? (healthz.isError ? "error" : null), t: "text-health" },
            { l: "/api/health", v: health.data ? (health.data.ok ? "ok" : "fail") : health.isError ? "error" : null, t: "text-service" },
            { l: "uptime", v: s ? fmtUptime(s.uptimeSeconds) : null, t: "text-uptime" },
            { l: "smoke hits", v: s ? s.smokeTestHits.toLocaleString() : null, t: "text-hits" },
            { l: "avg latency (session)", v: avg != null ? `${avg} ms` : "--", t: "text-avg" },
          ].map((k, i) => (
            <div key={k.l} className={cn("border-card-border px-4 py-3", i > 0 && "md:border-l", i % 2 === 1 && "border-l", i >= 2 && "border-t md:border-t-0")}>
              <div className="font-mono text-[10px] uppercase text-muted-foreground">{k.l}</div>
              {k.v == null ? <Skeleton className="mt-1.5 h-6 w-20" /> : <div className="mt-0.5 text-xl font-extrabold tabular-nums tracking-tight" data-testid={k.t}>{k.v}</div>}
            </div>
          ))}
        </div>

        {status.isError && (
          <div className="flex items-center justify-between rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm">
            <span className="flex items-center gap-2 text-destructive"><AlertTriangle className="h-4 w-4" /> Could not reach /api/status.</span>
            <button onClick={() => status.refetch()} className="rounded border border-destructive/30 px-2.5 py-1 font-mono text-xs hover:bg-destructive/10" data-testid="button-retry-status">retry</button>
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-[1.25fr_1fr]">
          <Panel kicker="01" title="Smoke test" right={<span className="font-mono text-[10px] text-muted-foreground">/api/smoke-test</span>}>
            <div className="grid gap-4 p-4 md:grid-cols-[auto_1fr]">
              <div className="flex gap-2 md:flex-col">
                {(["GET", "POST"] as const).map((m) => (
                  <button
                    key={m}
                    onClick={m === "GET" ? pingGet : pingPost}
                    disabled={busy !== null}
                    data-testid={`button-ping-${m.toLowerCase()}`}
                    className={cn(
                      "group flex flex-1 items-center justify-center gap-2 rounded-md px-5 py-3 font-mono text-sm font-bold transition-transform active:scale-[.97] disabled:opacity-60 md:w-40",
                      m === "GET" ? "bg-primary text-primary-foreground" : "bg-accent text-accent-foreground",
                    )}
                  >
                    {busy === m ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4 transition-transform group-hover:rotate-12" />}
                    {m} ping
                  </button>
                ))}
              </div>
              <div className="rounded-md bg-sidebar p-3 font-mono text-xs text-sidebar-foreground" data-testid="text-smoke-response">
                {last ? (
                  <div key={last.timestamp + last.requestCount} className="row-in grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                    <span className="text-sidebar-foreground/50">ok</span><span className={last.ok ? "text-[hsl(158_64%_55%)]" : "text-destructive"}>{String(last.ok)}</span>
                    <span className="text-sidebar-foreground/50">status</span><span>{last.status}</span>
                    <span className="text-sidebar-foreground/50">service</span><span>{last.service}</span>
                    <span className="text-sidebar-foreground/50">timestamp</span><span>{last.timestamp}</span>
                    <span className="text-sidebar-foreground/50">uptime</span><span>{fmtUptime(last.uptimeSeconds)}</span>
                    <span className="text-sidebar-foreground/50">requestCount</span><span className="text-accent">#{last.requestCount}</span>
                    <span className="text-sidebar-foreground/50">latency</span><span>{log[0]?.ms} ms</span>
                  </div>
                ) : (
                  <div className="flex h-full min-h-[120px] items-center text-sidebar-foreground/50">$ awaiting first ping -- fire GET or POST to probe the server.</div>
                )}
              </div>
            </div>
            <div className="border-t border-card-border">
              {log.length === 0 ? (
                <p className="px-4 py-3 font-mono text-[11px] text-muted-foreground">No pings this session.</p>
              ) : (
                <ul className="max-h-48 divide-y divide-card-border overflow-auto">
                  {log.map((p, i) => (
                    <li key={p.id} className="row-in flex items-center gap-3 px-4 py-1.5 font-mono text-[11px]" data-testid={`row-ping-${i}`}>
                      <span className={cn("w-11 rounded px-1.5 py-0.5 text-center font-bold", METHOD_STYLE[p.method])}>{p.method}</span>
                      <span className={p.ok ? "text-[hsl(158_64%_32%)]" : "text-destructive"}>{p.ok ? "200" : "ERR"}</span>
                      <span className="tabular-nums">{p.ms} ms</span>
                      <span className="flex-1 truncate text-muted-foreground">{p.error ?? new Date(p.at).toLocaleTimeString()}</span>
                      {p.count != null && <span className="text-muted-foreground">#{p.count}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Panel>

          <Panel kicker="02" title="Configuration readiness">
            <div className="divide-y divide-card-border">
              {!s && status.isLoading && [0, 1, 2, 3].map((i) => <div key={i} className="px-4 py-3"><Skeleton className="h-5 w-full" /></div>)}
              {config.map((c) => (
                <div key={c.k} className="flex items-center gap-3 px-4 py-3" data-testid={`status-config-${c.k.toLowerCase()}`}>
                  <span className={cn("grid h-6 w-6 place-items-center rounded", c.ok ? "bg-[hsl(158_64%_38%/.14)] text-[hsl(158_64%_30%)]" : "bg-destructive/10 text-destructive")}>
                    {c.ok ? <Check className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-xs font-bold">{c.k}</div>
                    <div className="truncate text-xs text-muted-foreground">{c.note}</div>
                  </div>
                  <span className={cn("font-mono text-[10px] font-bold", c.ok ? "text-[hsl(158_64%_30%)]" : "text-destructive")}>{c.ok ? "READY" : "UNSET"}</span>
                </div>
              ))}
              {s && (
                <div className="flex items-center gap-3 bg-accent/10 px-4 py-3" data-testid="status-usage-guard">
                  <span className="grid h-6 w-6 place-items-center rounded bg-accent/30 text-[hsl(32_80%_28%)]">
                    {s.usageLimitGuardRemoved ? <ShieldOff className="h-3.5 w-3.5" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-xs font-bold">USAGE_LIMIT_GUARD</div>
                    <div className="text-xs text-muted-foreground">{s.usageLimitGuardRemoved ? "Removed in Worker migration -- requests are unmetered." : "Guard active -- requests are metered."}</div>
                  </div>
                  <span className="font-mono text-[10px] font-bold text-[hsl(32_80%_28%)]">{s.usageLimitGuardRemoved ? "OFF" : "ON"}</span>
                </div>
              )}
            </div>
          </Panel>
        </div>

        <Panel kicker="03" title="Endpoint directory" right={<span className="font-mono text-[10px] text-muted-foreground">{endpoints.length}/{s?.endpoints.length ?? 0} routes</span>}>
          <div className="flex flex-wrap items-center gap-2 border-b border-card-border px-4 py-2.5">
            <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-md border border-input bg-background px-2.5 py-1.5 focus-within:ring-2 focus-within:ring-ring/30">
              <Search className="h-3.5 w-3.5 text-muted-foreground" />
              <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by path, method, description" className="w-full bg-transparent font-mono text-xs outline-none" data-testid="input-filter-endpoints" />
            </label>
            <div className="flex flex-wrap gap-1">
              {["all", ...groups].map((g) => (
                <button key={g} onClick={() => setGroup(g)} data-testid={`button-group-${g}`}
                  className={cn("rounded-md px-2.5 py-1 font-mono text-[11px] transition-colors", group === g ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}>
                  {g}
                </button>
              ))}
            </div>
          </div>
          {status.isLoading ? (
            <div className="space-y-2 p-4">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-7 w-full" />)}</div>
          ) : endpoints.length === 0 ? (
            <div className="px-4 py-10 text-center">
              <div className="font-mono text-xs text-muted-foreground">No routes match "{filter}"{group !== "all" ? ` in ${group}` : ""}.</div>
              <button onClick={() => { setFilter(""); setGroup("all"); }} className="mt-2 font-mono text-xs text-primary underline underline-offset-2" data-testid="button-clear-filter">clear filters</button>
            </div>
          ) : (
            <ul className="divide-y divide-card-border">
              {endpoints.map((e, i) => {
                const key = `${e.method}-${e.path}`;
                const isCopied = copied === e.path;
                return (
                  <li key={key} className="row-in group grid grid-cols-[56px_1fr_auto] items-center gap-3 px-4 py-2 hover:bg-muted/50 md:grid-cols-[56px_minmax(220px,1.1fr)_90px_1.4fr_auto]" style={{ animationDelay: `${Math.min(i, 15) * 18}ms` }} data-testid={`row-endpoint-${i}`}>
                    <span className={cn("rounded px-1.5 py-0.5 text-center font-mono text-[10px] font-bold", METHOD_STYLE[e.method.toUpperCase()] ?? "bg-muted")}>{e.method.toUpperCase()}</span>
                    <code className="truncate font-mono text-xs font-medium">{e.path}</code>
                    <span className="hidden font-mono text-[10px] uppercase text-muted-foreground md:block">{e.group}</span>
                    <span className="hidden truncate text-xs text-muted-foreground md:block">{e.description}</span>
                    <button onClick={() => copy(e.path)} data-testid={`button-copy-${i}`} aria-label={`Copy ${e.path}`}
                      className={cn("flex items-center gap-1 rounded px-2 py-1 font-mono text-[10px] transition-all", isCopied ? "bg-[hsl(158_64%_38%)] text-white" : "text-muted-foreground opacity-70 hover:bg-secondary hover:opacity-100 group-hover:opacity-100")}>
                      {isCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      {isCopied ? "copied" : "copy url"}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <footer className="pb-4 text-center font-mono text-[10px] text-muted-foreground">
          {s?.service ?? health.data?.service ?? "mirror-yield"} -- health polls every 15s, status every 10s
        </footer>
      </main>
    </div>
  );
}
