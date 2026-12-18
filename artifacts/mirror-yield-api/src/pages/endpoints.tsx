import { useMemo, useState } from "react";
import { useGetServerStatus } from "@workspace/api-client-react";
import { Check, Copy, Search } from "lucide-react";
import { cn } from "@/lib/utils";

const METHOD_STYLE: Record<string, string> = {
  GET: "bg-emerald-100 text-emerald-800",
  POST: "bg-blue-100 text-blue-800",
  PUT: "bg-amber-100 text-amber-800",
  PATCH: "bg-amber-100 text-amber-800",
  DELETE: "bg-red-100 text-red-800",
};

export default function Endpoints() {
  const status = useGetServerStatus();
  const [filter, setFilter] = useState("");
  const [group, setGroup] = useState("all");
  const [copied, setCopied] = useState<string | null>(null);

  const allEndpoints = (status.data?.endpoints ?? []).filter(
    (endpoint) => !/\/smoke-?test$/i.test(endpoint.path),
  );
  const groups = useMemo(
    () => Array.from(new Set(allEndpoints.map((endpoint) => endpoint.group))).sort(),
    [allEndpoints],
  );
  const endpoints = useMemo(() => {
    const query = filter.trim().toLowerCase();
    return allEndpoints.filter(
      (endpoint) =>
        (group === "all" || endpoint.group === group) &&
        (!query ||
          `${endpoint.method} ${endpoint.path} ${endpoint.description} ${endpoint.group}`
            .toLowerCase()
            .includes(query)),
    );
  }, [allEndpoints, filter, group]);

  const copyUrl = async (path: string) => {
    const url = `${window.location.origin}${path}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(path);
      window.setTimeout(() => setCopied((value) => (value === path ? null : value)), 1400);
    } catch {
      window.prompt("Copy endpoint URL", url);
    }
  };

  return (
    <div className="min-h-screen grid-bg">
      <header className="bg-sidebar text-sidebar-foreground">
        <div className="mx-auto max-w-7xl px-4 py-4 md:px-6">
          <div className="flex items-center gap-3">
            <div className="grid h-8 w-8 place-items-center rounded bg-accent font-mono text-sm font-bold text-accent-foreground">
              MY
            </div>
            <div>
              <h1 className="text-base font-extrabold leading-none tracking-tight">
                Mirror Yield <span className="text-sidebar-foreground/50">/ endpoints</span>
              </h1>
              <p className="mt-1 font-mono text-[10px] text-sidebar-foreground/55">
                API endpoint directory
              </p>
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 md:px-6">
        <section className="overflow-hidden rounded-lg border border-card-border bg-card">
          <div className="flex items-center justify-between border-b border-card-border px-4 py-3">
            <h2 className="text-sm font-bold tracking-tight">Endpoints</h2>
            <span className="font-mono text-[10px] text-muted-foreground">
              {status.isLoading ? "Loading" : `${endpoints.length} routes`}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b border-card-border px-4 py-3">
            <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-md border border-input bg-background px-2.5 py-2 focus-within:ring-2 focus-within:ring-ring/30">
              <Search className="h-3.5 w-3.5 text-muted-foreground" />
              <input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Filter endpoints"
                className="w-full bg-transparent font-mono text-xs outline-none"
                aria-label="Filter endpoints"
              />
            </label>
            <div className="flex flex-wrap gap-1">
              {["all", ...groups].map((value) => (
                <button
                  key={value}
                  onClick={() => setGroup(value)}
                  className={cn(
                    "rounded-md px-2.5 py-1.5 font-mono text-[11px] transition-colors",
                    group === value
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-muted",
                  )}
                >
                  {value}
                </button>
              ))}
            </div>
          </div>

          {status.isLoading ? (
            <p className="px-4 py-8 text-sm text-muted-foreground">Loading endpoints…</p>
          ) : status.isError ? (
            <div className="flex items-center justify-between gap-4 px-4 py-8">
              <p className="text-sm text-muted-foreground">Could not load endpoints.</p>
              <button
                onClick={() => void status.refetch()}
                className="rounded border border-card-border px-3 py-1.5 font-mono text-xs hover:bg-muted"
              >
                Retry
              </button>
            </div>
          ) : endpoints.length === 0 ? (
            <div className="px-4 py-10 text-center">
              <p className="font-mono text-xs text-muted-foreground">
                No endpoints match this filter.
              </p>
              <button
                onClick={() => {
                  setFilter("");
                  setGroup("all");
                }}
                className="mt-2 font-mono text-xs text-primary underline underline-offset-2"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <ul className="divide-y divide-card-border">
              {endpoints.map((endpoint, index) => {
                const isCopied = copied === endpoint.path;
                return (
                  <li
                    key={`${endpoint.method}-${endpoint.path}`}
                    className="group grid grid-cols-[56px_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/50 md:grid-cols-[56px_minmax(220px,1.1fr)_100px_1.4fr_auto]"
                  >
                    <span
                      className={cn(
                        "rounded px-1.5 py-1 text-center font-mono text-[10px] font-bold",
                        METHOD_STYLE[endpoint.method.toUpperCase()] ?? "bg-muted",
                      )}
                    >
                      {endpoint.method.toUpperCase()}
                    </span>
                    <code className="truncate font-mono text-xs font-medium">
                      {endpoint.path}
                    </code>
                    <span className="hidden font-mono text-[10px] uppercase text-muted-foreground md:block">
                      {endpoint.group}
                    </span>
                    <span className="hidden truncate text-xs text-muted-foreground md:block">
                      {endpoint.description}
                    </span>
                    <button
                      onClick={() => void copyUrl(endpoint.path)}
                      aria-label={`Copy ${endpoint.path}`}
                      className={cn(
                        "flex items-center gap-1 rounded px-2 py-1 font-mono text-[10px] transition-colors",
                        isCopied
                          ? "bg-emerald-600 text-white"
                          : "text-muted-foreground hover:bg-secondary",
                      )}
                    >
                      {isCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      {isCopied ? "Copied" : "Copy URL"}
                    </button>
                    <span className="sr-only">Endpoint {index + 1}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}
