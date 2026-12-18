import { Router, type IRouter } from "express";
import {
  HealthCheckResponse,
  GetHealthResponse,
  RunSmokeTestResponse,
  GetServerStatusResponse,
} from "@workspace/api-zod";
import { getWorkerEnv } from "../lib/worker-helpers";

const router: IRouter = Router();

let smokeTestHits = 0;

const ENDPOINTS = [
  { method: "GET", path: "/api/healthz", group: "Health", description: "Startup health probe" },
  { method: "GET", path: "/api/health", group: "Health", description: "Service health status" },
  { method: "GET", path: "/api/smoke-test", group: "Health", description: "Lightweight uptime & usage ping" },
  { method: "POST", path: "/api/smoke-test", group: "Health", description: "Lightweight uptime & usage ping (POST)" },
  { method: "GET", path: "/api/stocks", group: "Market", description: "Live Nasdaq stock screener feed" },
  { method: "POST", path: "/api/auth/register", group: "Auth", description: "Register a new user account" },
  { method: "POST", path: "/api/auth/login", group: "Auth", description: "Authenticate user and issue token" },
  { method: "GET", path: "/api/auth/me", group: "Auth", description: "Fetch current authenticated user" },
  { method: "POST", path: "/api/portfolio/action", group: "Portfolio", description: "Invest or withdraw from balance" },
  { method: "PATCH", path: "/api/portfolio/profile", group: "Portfolio", description: "Update profile name and preferences" },
  { method: "GET", path: "/api/deposit-config", group: "Deposits", description: "Get BTC/ETH/SOL deposit wallet options" },
  { method: "POST", path: "/api/deposits", group: "Deposits", description: "Queue a pending crypto deposit" },
  { method: "GET", path: "/api/admin/status", group: "Admin", description: "Check admin claim & unlock status" },
  { method: "POST", path: "/api/admin/claim", group: "Admin", description: "First-run admin passcode claim" },
  { method: "POST", path: "/api/admin/unlock", group: "Admin", description: "Unlock admin session token" },
  { method: "GET", path: "/api/admin/overview", group: "Admin", description: "Fetch config, deposits, users, and activities" },
  { method: "PUT", path: "/api/admin/config", group: "Admin", description: "Update deposit wallet addresses" },
  { method: "POST", path: "/api/admin/deposits/:depositId/decision", group: "Admin", description: "Approve or reject a pending deposit" },
  { method: "PATCH", path: "/api/admin/users/:userId", group: "Admin", description: "Update user balances, profile, or status" },
  { method: "DELETE", path: "/api/admin/users/:userId", group: "Admin", description: "Delete a user account" },
  { method: "POST", path: "/api/admin/users/:userId/transactions", group: "Admin", description: "Add transaction history entry" },
  { method: "DELETE", path: "/api/admin/users/:userId/transactions", group: "Admin", description: "Clear user transaction history" },
  { method: "PATCH", path: "/api/admin/users/:userId/transactions/:txId", group: "Admin", description: "Edit a single transaction entry" },
  { method: "DELETE", path: "/api/admin/users/:userId/transactions/:txId", group: "Admin", description: "Delete a single transaction entry" },
];

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

router.get("/health", (_req, res) => {
  const data = GetHealthResponse.parse({
    ok: true,
    service: "mirror-yield-api",
  });
  res.json(data);
});

function handleSmokeTest(_req: unknown, res: { json: (body: unknown) => void }) {
  smokeTestHits += 1;
  const data = RunSmokeTestResponse.parse({
    ok: true,
    service: "mirror-yield-api",
    status: "up",
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    requestCount: smokeTestHits,
  });
  res.json(data);
}

router.get("/smoke-test", handleSmokeTest);
router.post("/smoke-test", handleSmokeTest);
router.get("/smoketest", handleSmokeTest);
router.post("/smoketest", handleSmokeTest);

router.get("/status", (_req, res) => {
  const env = getWorkerEnv();
  const data = GetServerStatusResponse.parse({
    service: "mirror-yield-api",
    usageLimitGuardRemoved: true,
    uptimeSeconds: Math.floor(process.uptime()),
    smokeTestHits,
    githubTokenConfigured: Boolean(env.GITHUB_TOKEN.trim()),
    sessionSecretConfigured: Boolean(env.SESSION_SECRET.trim()),
    adminPasscodeConfigured: Boolean(env.ADMIN_PASSCODE.trim()),
    githubOwner: env.GITHUB_OWNER,
    githubRepo: env.GITHUB_REPO,
    endpoints: ENDPOINTS,
  });
  res.json(data);
});

export default router;
