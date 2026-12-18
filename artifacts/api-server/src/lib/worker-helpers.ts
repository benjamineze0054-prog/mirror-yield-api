import type { Request } from "express";
import { webcrypto } from "node:crypto";

const subtle = webcrypto.subtle;

export interface WorkerEnv {
  GITHUB_TOKEN: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  SESSION_SECRET: string;
  ADMIN_PASSCODE: string;
}

export function getWorkerEnv(): WorkerEnv {
  return {
    GITHUB_TOKEN: process.env["GITHUB_TOKEN"] || "",
    GITHUB_OWNER: process.env["GITHUB_OWNER"] || "lourdjvke",
    GITHUB_REPO: process.env["GITHUB_REPO"] || "mirror-yield-db",
    SESSION_SECRET: process.env["SESSION_SECRET"] || "",
    ADMIN_PASSCODE: process.env["ADMIN_PASSCODE"] || "",
  };
}

export interface UserTransaction {
  id: string;
  title: string;
  category: string;
  amount: number;
  daysAgo: number;
  icon: string;
  status: string;
  depositId?: string;
}

export interface UserFund {
  name: string;
  value: number;
  returnPct: number;
  gains: number;
  risk: string;
}

export interface UserStockHolding {
  symbol: string;
  name: string;
  value: number;
}

export interface UserPrefs {
  notif: boolean;
  faceId: boolean;
  hideBalances: boolean;
}

export interface UserRecord {
  id: string;
  name: string;
  country: string;
  phone: string;
  email: string;
  passwordHash: string;
  passwordSalt: string;
  status: string;
  createdAt: string;
  referredBy: string | null;
  referralBonusAwarded: number;
  referralCount: number;
  referralEarnings: number;
  checking: number;
  savings: number;
  totalReturns: number;
  funds: UserFund[];
  stockHoldings: UserStockHolding[];
  prefs: UserPrefs;
  notificationsRead: boolean;
  nextTxNum: number;
  transactions: UserTransaction[];
}

export interface DepositOption {
  symbol: string;
  label: string;
  network: string;
  address: string;
  enabled: boolean;
}

export interface DepositConfig {
  updatedAt?: string;
  options: DepositOption[];
}

export interface DepositRecord {
  id: string;
  txId: string;
  userId: string;
  userName: string;
  userEmail: string;
  coin: string;
  amount: number;
  walletAddress: string;
  status: string;
  createdAt: string;
  reviewedAt?: string;
}

export interface AdminSecurity {
  claimed: boolean;
  passcodeHash?: string;
  passcodeSalt?: string;
  claimedBy?: string;
  claimedAt?: string;
}

export interface TokenPayload {
  sub: string;
  email?: string;
  role?: string;
  exp: number;
}

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(b64u: string): string {
  const b64 =
    b64u.replace(/-/g, "+").replace(/_/g, "/") +
    "===".slice((b64u.length + 3) % 4);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeUtf8Base64(str: string): string {
  return Buffer.from(str, "utf8").toString("base64");
}

export function decodeUtf8Base64(b64: string): string {
  const clean = b64.replace(/\s+/g, "");
  return Buffer.from(clean, "base64").toString("utf8");
}

export async function hashPassword(
  password: string,
  saltHex?: string,
): Promise<{ hashHex: string; saltHex: string }> {
  const salt = saltHex
    ? fromHex(saltHex)
    : webcrypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return {
    hashHex: toHex(bits),
    saltHex: toHex(salt),
  };
}

export async function signToken(
  payload: TokenPayload,
  secret: string,
): Promise<string> {
  const data = toBase64Url(JSON.stringify(payload));
  const key = await subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return `${data}.${toBase64Url(String.fromCharCode(...new Uint8Array(sig)))}`;
}

export async function verifyToken(
  token: string,
  secret: string,
): Promise<TokenPayload | null> {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const key = await subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expectedSigBuf = await subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(data),
  );
  const expectedSig = toBase64Url(
    String.fromCharCode(...new Uint8Array(expectedSigBuf)),
  );
  if (!timingSafeEqual(sig, expectedSig)) return null;
  try {
    const payload = JSON.parse(fromBase64Url(data)) as TokenPayload;
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function ghFetch(
  env: WorkerEnv,
  path: string,
  opts: RequestInit = {},
): Promise<Response> {
  const owner = env.GITHUB_OWNER || "lourdjvke";
  const repo = env.GITHUB_REPO || "mirror-yield-db";
  return fetch(
    `https://api.github.com/repos/${owner}/${repo}/contents/${path}`,
    {
      ...opts,
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "mirror-yield-api-server",
        "Content-Type": "application/json",
        ...(opts.headers || {}),
      },
    },
  );
}

export async function readJsonFile<T>(
  env: WorkerEnv,
  path: string,
  fallback: T,
): Promise<{ data: T; sha: string | null }> {
  const res = await ghFetch(env, path);
  if (res.status === 404) {
    return { data: fallback, sha: null };
  }
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Storage read error (${res.status}): ${txt}`);
  }
  const file = (await res.json()) as { content?: string; sha: string };
  const decoded = decodeUtf8Base64(file.content || "");
  return {
    data: JSON.parse(decoded) as T,
    sha: file.sha,
  };
}

export async function writeJsonFile(
  env: WorkerEnv,
  path: string,
  data: unknown,
  sha: string | null,
  message: string,
): Promise<Response> {
  const body: { message: string; content: string; sha?: string } = {
    message,
    content: encodeUtf8Base64(JSON.stringify(data, null, 2)),
  };
  if (sha) body.sha = sha;
  return ghFetch(env, path, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export type MutateResult<T, M = Record<string, unknown>> =
  | { abort: true; status: number; error: string }
  | { ok: true; abort?: false; data: T; meta?: M };

export async function mutateJsonFile<T, M = Record<string, unknown>>(
  env: WorkerEnv,
  path: string,
  fallback: T,
  message: string,
  mutator: (
    data: T,
  ) =>
    | Promise<
        | { abort: true; status: number; error: string }
        | { abort?: false; data?: T; meta?: M }
      >
    | { abort: true; status: number; error: string }
    | { abort?: false; data?: T; meta?: M },
): Promise<MutateResult<T, M>> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, sha } = await readJsonFile<T>(env, path, fallback);
    const result = await mutator(data);
    if (result && result.abort) {
      return result;
    }
    const nextData = result && "data" in result && result.data !== undefined ? result.data : data;
    const putRes = await writeJsonFile(env, path, nextData, sha, message);
    if (putRes.ok) {
      return { ok: true, data: nextData, meta: result?.meta };
    }
    if (putRes.status !== 409) {
      const txt = await putRes.text();
      throw new Error(`Storage write error (${putRes.status}): ${txt}`);
    }
  }
  throw new Error("Concurrent update conflict, please retry.");
}

export function sanitizeUser(
  user: UserRecord,
): Omit<UserRecord, "passwordHash" | "passwordSalt"> {
  const { passwordHash: _h, passwordSalt: _s, ...safe } = user;
  return safe;
}

export function createInitialUserState(params: {
  id: string;
  name: string;
  country: string;
  phone: string;
  email: string;
  passwordHash: string;
  passwordSalt: string;
  referredBy?: string | null;
  referralBonusAwarded?: number;
  checking?: number;
  nextTxNum?: number;
  transactions?: UserTransaction[];
}): UserRecord {
  return {
    id: params.id,
    name: params.name,
    country: params.country,
    phone: params.phone,
    email: params.email,
    passwordHash: params.passwordHash,
    passwordSalt: params.passwordSalt,
    status: "active",
    createdAt: new Date().toISOString(),
    referredBy: params.referredBy ?? null,
    referralBonusAwarded: params.referralBonusAwarded ?? 0,
    referralCount: 0,
    referralEarnings: 0,
    checking: params.checking ?? 0,
    savings: 0,
    totalReturns: 0,
    funds: [],
    stockHoldings: [],
    prefs: {
      notif: true,
      faceId: true,
      hideBalances: false,
    },
    notificationsRead: false,
    nextTxNum: params.nextTxNum ?? 0,
    transactions: params.transactions ?? [],
  };
}

export async function recordActivity(
  env: WorkerEnv,
  event: Record<string, unknown>,
): Promise<void> {
  try {
    const entry = {
      id: `act_${webcrypto.randomUUID().slice(0, 10)}`,
      createdAt: new Date().toISOString(),
      ...event,
    };
    await mutateJsonFile<unknown[]>(
      env,
      "admin/activities.json",
      [],
      `activity: ${String(event.type || "event")}`,
      (list) => {
        const current = Array.isArray(list) ? list : [];
        return { data: [entry, ...current].slice(0, 300) };
      },
    );
  } catch {
    // Non-fatal activity logging
  }
}

export function iconForCategory(category: string): string {
  if (category === "Deposit") return "recv";
  if (category === "Withdrawal") return "bank";
  if (category === "Dividend") return "gift";
  return "trend";
}

export async function authenticateRequest(
  req: Request,
  env: WorkerEnv,
): Promise<TokenPayload | null> {
  const authHeader = req.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  const payload = await verifyToken(token, env.SESSION_SECRET);
  if (!payload || !payload.sub) return null;
  return payload;
}

export async function authenticateAdmin(
  req: Request,
  env: WorkerEnv,
): Promise<{ adminPayload: TokenPayload } | null> {
  const adminToken = req.get("X-Admin-Token") || "";
  const adminPayload = await verifyToken(adminToken, env.SESSION_SECRET);
  if (!adminPayload || adminPayload.role !== "admin") {
    return null;
  }
  return { adminPayload };
}
