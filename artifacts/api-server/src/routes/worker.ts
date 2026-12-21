import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { webcrypto } from "node:crypto";
import {
  getWorkerEnv,
  hashPassword,
  signToken,
  timingSafeEqual,
  readJsonFile,
  writeJsonFile,
  mutateJsonFile,
  sanitizeUser,
  createInitialUserState,
  recordActivity,
  iconForCategory,
  authenticateRequest,
  authenticateAdmin,
  type UserRecord,
  type DepositConfig,
  type DepositRecord,
  type AdminSecurity,
} from "../lib/worker-helpers";

const router: IRouter = Router();

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
}

// Live Nasdaq Stock Screener
router.get(
  "/stocks",
  asyncHandler(async (req, res) => {
    const response = await fetch(
      "https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=60&offset=0",
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
          Accept: "application/json",
        },
      },
    );
    if (!response.ok) {
      res
        .status(502)
        .json({ error: `Market feed unavailable (${response.status})`, stocks: [] });
      return;
    }

    const json = (await response.json()) as {
      data?: { table?: { rows?: Array<Record<string, unknown>> } };
    };
    const rows = json?.data?.table?.rows || [];

    const parseDollar = (val: unknown) => {
      const num = parseFloat(String(val || "").replace(/[^0-9.-]/g, ""));
      return Number.isFinite(num) ? num : 0;
    };
    const parseCap = (val: unknown) => {
      const num = parseFloat(String(val || "").replace(/[^0-9.]/g, ""));
      return Number.isFinite(num) ? num : 0;
    };
    const fmtCap = (cap: number) => {
      if (cap >= 1e12) return `$${(cap / 1e12).toFixed(2)}T`;
      if (cap >= 1e9) return `$${(cap / 1e9).toFixed(1)}B`;
      if (cap >= 1e6) return `$${(cap / 1e6).toFixed(1)}M`;
      return `$${cap.toLocaleString("en-US")}`;
    };

    const parsed = rows
      .filter((r) => r.symbol && r.lastsale)
      .map((r) => {
        const capNum = parseCap(r.marketCap);
        const cleanName = String(r.name || "")
          .replace(/\s+Common Stock.*$/i, "")
          .replace(/\s+Class [A-Z].*$/i, "")
          .replace(/\s+Inc\.?$/i, " Inc.")
          .trim();
        return {
          symbol: String(r.symbol).trim(),
          name: cleanName || String(r.name || ""),
          price: parseDollar(r.lastsale),
          netChange: parseDollar(r.netchange),
          pctChange: parseDollar(r.pctchange),
          marketCap: fmtCap(capNum),
          marketCapNum: capNum,
        };
      })
      .filter((s) => s.price > 0)
      .sort((a, b) => b.marketCapNum - a.marketCapNum);

    const q = String(req.query["q"] || "").trim().toLowerCase();
    const filtered = q
      ? parsed.filter(
          (s) =>
            s.symbol.toLowerCase().includes(q) ||
            s.name.toLowerCase().includes(q),
        )
      : parsed;

    res.json({
      stocks: filtered,
      updatedAt: new Date().toISOString(),
      source: "nasdaq",
    });
  }),
);

// Require GitHub + Session config for all storage-backed routes below
router.use((_req, res, next) => {
  const env = getWorkerEnv();
  if (!env.GITHUB_TOKEN || !env.SESSION_SECRET) {
    res.status(500).json({ error: "Server configuration incomplete." });
    return;
  }
  next();
});

// 0. Reset Password
router.post(
  "/auth/reset-password",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const resendKey = (process.env.RESEND_API_KEY || "").trim();
    if (!resendKey) {
      res.status(500).json({ error: "Email service not configured." });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const email = String(body.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: "Please enter a valid email address." });
      return;
    }

    const tempPassword = `MC-${Math.random().toString(36).slice(2, 10)}`;
    const { hashHex, saltHex } = await hashPassword(tempPassword);
    let found = false;
    await mutateJsonFile<UserRecord[]>(
      env,
      "authentication/users.json",
      [],
      `auth: reset password ${email}`,
      (users) => {
        const idx = users.findIndex((u) => String(u.email || "").toLowerCase() === email);
        if (idx !== -1) {
          found = true;
          users[idx] = { ...users[idx], passwordHash: hashHex, passwordSalt: saltHex };
        }
        return users;
      }
    );

    if (!found) {
      res.status(404).json({ error: "No account found with that email." });
      return;
    }

    const emailRes = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "MirrorCharts <noreply@mirrorcharts.com>",
        to: [email],
        subject: "Your MirrorCharts Password Reset",
        html: `<p>Your temporary MirrorCharts password is: <strong>${tempPassword}</strong></p><p>Please log in at <a href="https://mirrorcharts.com/login">mirrorcharts.com/login</a>.</p>`,
      }),
    });

    if (!emailRes.ok) {
      res.status(500).json({ error: "Failed to send reset email." });
      return;
    }

    res.json({ ok: true, message: "Password reset email sent." });
  })
);

// 0b. Transfer Sessions (30-min countdown)
const liveSessions = new Map<string, Record<string, unknown>>();

router.post(
  "/transfer-sessions",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const body = (req.body || {}) as Record<string, unknown>;
    const asset = String(body.asset || "BTC").toUpperCase();
    const amountUsd = Number(body.amountUsd || 0);
    const uid = String(body.uid || body.userId || "user");
    let email = String(body.email || "");
    if (!email && uid !== "user") {
      const { data: users } = await readJsonFile<UserRecord[]>(env, "authentication/users.json", []);
      const found = (Array.isArray(users) ? users : []).find((u) => u.id === uid);
      if (found?.email) email = found.email;
    }
    const now = Date.now();
    const session = {
      id: `sess_${Math.random().toString(36).slice(2, 10)}`,
      uid,
      email,
      userName: String(body.userName || "User"),
      type: String(body.type || "deposit"),
      asset,
      walletAddress: String(body.walletAddress || ""),
      amount: Number(body.amount || amountUsd || 0),
      status: "active",
      createdAt: now,
      expiresAt: now + 30 * 60 * 1000,
    };
    liveSessions.set(session.id, session);
    res.json({ session });
  })
);

router.get(
  "/transfer-sessions/:id",
  asyncHandler(async (req, res) => {
    const session = liveSessions.get(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Session not found." });
      return;
    }
    res.json({ session });
  })
);

router.patch(
  "/transfer-sessions/:id",
  asyncHandler(async (req, res) => {
    const existing = liveSessions.get(req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Session not found." });
      return;
    }
    const patch = (req.body || {}) as Record<string, unknown>;
    const updated = { ...existing, ...patch };
    liveSessions.set(req.params.id, updated);
    res.json({ session: updated });
  })
);

router.post(
  "/admin/sessions/:id/decision",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }
    const existing = liveSessions.get(req.params.id);
    if (existing) {
      const body = (req.body || {}) as Record<string, unknown>;
      const decision = String(body.decision || "approved");
      liveSessions.set(req.params.id, {
        ...existing,
        status: decision,
        reviewedAt: Date.now(),
      });
    }
    res.json({ ok: true });
  })
);

router.post(
  "/withdrawals",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const auth = await authenticateRequest(req, env);
    if (!auth) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const asset = String(body.asset || body.coin || "BTC").toUpperCase();
    const amount = Number(body.amount || 0);
    const source = String(body.source || "checking").toLowerCase() === "savings" ? "savings" : "checking";
    const walletAddress = String(body.walletAddress || "");
    const txHash = String(body.txHash || "");
    const fee = Math.round(amount * 0.1 * 100) / 100;
    const totalDebit = Math.round((amount + fee) * 100) / 100;
    const txId = `WDR-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;

    const result = await mutateJsonFile<
      UserRecord[],
      { user: ReturnType<typeof sanitizeUser>; userName: string; email: string }
    >(
      env,
      "authentication/users.json",
      [],
      `withdrawal: ${txId} for ${auth.email || auth.sub}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === auth.sub);
        if (idx === -1) return { abort: true, status: 404, error: "User not found" };
        const user = users[idx];
        const currentBal = source === "savings" ? Number(user.savings || 0) : Number(user.checking || 0);
        if (amount <= 0 || currentBal < amount) {
          return { abort: true, status: 400, error: "Insufficient balance" };
        }

        const nextChecking = source === "checking" ? Math.round((currentBal - amount) * 100) / 100 : user.checking;
        const nextSavings = source === "savings" ? Math.round((currentBal - amount) * 100) / 100 : user.savings;
        const txNum = (user.nextTxNum || (user.transactions || []).length) + 1;
        const tx = {
          id: txId,
          title: `Withdraw · ${asset}`,
          category: "Withdrawal",
          amount: -amount,
          daysAgo: 0,
          icon: "arrow-up",
          status: "Pending",
        };
        const updated: UserRecord = {
          ...user,
          checking: nextChecking,
          savings: nextSavings,
          nextTxNum: txNum,
          transactions: [tx, ...(user.transactions || [])],
        };
        const nextUsers = [...users];
        nextUsers[idx] = updated;
        return {
          data: nextUsers,
          meta: {
            user: sanitizeUser(updated),
            userName: user.name || "User",
            email: user.email || auth.email || "",
          },
        };
      }
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    const record = {
      id: txId,
      txId,
      kind: "withdraw",
      type: "withdrawal",
      userId: auth.sub,
      uid: auth.sub,
      email: result.meta.email,
      userEmail: result.meta.email,
      userName: result.meta.userName,
      coin: asset,
      asset,
      amount,
      fee,
      totalDebit,
      source,
      walletAddress,
      txHash,
      status: "pending",
      createdAt: Date.now(),
    };
    await mutateJsonFile<Record<string, unknown>[], Record<string, never>>(
      env,
      "admin/deposits.json",
      [],
      `withdrawal: create ${txId}`,
      (items) => ({
        data: [record, ...(Array.isArray(items) ? items : [])],
        meta: {},
      })
    );
    res.json({ ok: true, withdrawal: record, fee, totalDebit, user: result.meta.user });
  })
);

// 1. Register
router.post(
  "/auth/register",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const body = (req.body || {}) as Record<string, unknown>;
    const name = String(body.name || "").trim();
    const country = String(body.country || "").trim();
    const phone = String(body.phone || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const referralCode = String(body.referralCode || "").trim();

    if (!name || !country || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({
        error: "Please complete all account fields with a valid email.",
      });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: "Password must be at least 6 characters." });
      return;
    }

    const { hashHex, saltHex } = await hashPassword(password);
    const userId = `usr_${webcrypto.randomUUID().slice(0, 12)}`;
    let createdUser: UserRecord | null = null;
    let referrerInfo: { id: string; email: string; name: string } | null = null;

    const result = await mutateJsonFile<UserRecord[]>(
      env,
      "authentication/users.json",
      [],
      `auth: register ${email}`,
      (users) => {
        if (users.some((u) => u.email === email)) {
          return {
            abort: true,
            status: 409,
            error: "An account with this email already exists.",
          };
        }

        const nextUsers = [...users];
        let initialChecking = 0;
        let initialTxNum = 0;
        let initialTransactions: UserRecord["transactions"] = [];
        let referredBy: string | null = null;
        let referralBonusAwarded = 0;

        if (referralCode) {
          const refIdx = nextUsers.findIndex(
            (u) => String(u.id || "").toLowerCase() === referralCode.toLowerCase(),
          );
          if (refIdx === -1) {
            return {
              abort: true,
              status: 400,
              error: "Referral code not found. Check the UID or leave blank.",
            };
          }
          const refUser = nextUsers[refIdx];
          const refTxNum =
            (refUser.nextTxNum || (refUser.transactions || []).length) + 1;
          const refTx = {
            id: `MY${10000 + refTxNum}`,
            title: `Referral Bonus · ${name}`,
            category: "Dividend",
            amount: 100,
            daysAgo: 0,
            icon: "gift",
            status: "Completed",
          };
          nextUsers[refIdx] = {
            ...refUser,
            checking: Math.round(((refUser.checking || 0) + 100) * 100) / 100,
            referralCount: (refUser.referralCount || 0) + 1,
            referralEarnings:
              Math.round(((refUser.referralEarnings || 0) + 100) * 100) / 100,
            nextTxNum: refTxNum,
            transactions: [refTx, ...(refUser.transactions || [])],
          };
          referrerInfo = {
            id: refUser.id,
            email: refUser.email,
            name: refUser.name,
          };
          referredBy = refUser.id;
          referralBonusAwarded = 100;
          initialChecking = 100;
          initialTxNum = 1;
          initialTransactions = [
            {
              id: "MY10001",
              title: "Referral Bonus · Welcome",
              category: "Deposit",
              amount: 100,
              daysAgo: 0,
              icon: "gift",
              status: "Completed",
            },
          ];
        }

        createdUser = createInitialUserState({
          id: userId,
          name,
          country,
          phone,
          email,
          passwordHash: hashHex,
          passwordSalt: saltHex,
          referredBy,
          referralBonusAwarded,
          checking: initialChecking,
          nextTxNum: initialTxNum,
          transactions: initialTransactions,
        });

        return { data: [...nextUsers, createdUser] };
      },
    );

    if (result.abort || !createdUser) {
      res.status(result.abort ? result.status : 500).json({
        error: result.abort ? result.error : "Registration failed.",
      });
      return;
    }

    const user: UserRecord = createdUser;

    await writeJsonFile(
      env,
      `authentication/${userId}.json`,
      {
        id: user.id,
        name: user.name,
        country: user.country,
        phone: user.phone,
        email: user.email,
        referredBy: user.referredBy,
        passwordHash: user.passwordHash,
        passwordSalt: user.passwordSalt,
        createdAt: user.createdAt,
      },
      null,
      `auth: create profile record ${userId}`,
    );

    const ref = referrerInfo as { id: string; email: string; name: string } | null;

    await recordActivity(env, {
      type: ref ? "referral" : "register",
      actor: email,
      userId: user.id,
      userName: name,
      summary: ref
        ? `${name} joined with referral code ${ref.id} ($100 bonus credited to both)`
        : `${name} created a new account ($0 initial balance)`,
      amount: ref ? 100 : 0,
    });

    const token = await signToken(
      {
        sub: user.id,
        email: user.email,
        exp: Date.now() + 24 * 60 * 60 * 1000,
      },
      env.SESSION_SECRET,
    );

    res.status(201).json({ token, user: sanitizeUser(user) });
  }),
);

// 2. Login
router.post(
  "/auth/login",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const body = (req.body || {}) as Record<string, unknown>;
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");

    if (!email || !password) {
      res.status(400).json({ error: "Email and password are required." });
      return;
    }

    const { data: users } = await readJsonFile<UserRecord[]>(
      env,
      "authentication/users.json",
      [],
    );
    const user = users.find((u) => u.email === email);
    if (!user) {
      res.status(404).json({
        error: "Account does not exist. Check your email or create an account.",
        code: "USER_NOT_FOUND",
      });
      return;
    }

    const { hashHex } = await hashPassword(password, user.passwordSalt);
    if (!timingSafeEqual(hashHex, user.passwordHash)) {
      res.status(401).json({
        error: "Incorrect password.",
        code: "INVALID_PASSWORD",
      });
      return;
    }

    if (user.status === "suspended") {
      res.status(403).json({ error: "This account has been suspended." });
      return;
    }

    const token = await signToken(
      {
        sub: user.id,
        email: user.email,
        exp: Date.now() + 24 * 60 * 60 * 1000,
      },
      env.SESSION_SECRET,
    );

    res.json({ token, user: sanitizeUser(user) });
  }),
);

// 3. Get Current Authenticated User
router.get(
  "/auth/me",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const auth = await authenticateRequest(req, env);
    if (!auth) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }

    const { data: users } = await readJsonFile<UserRecord[]>(
      env,
      "authentication/users.json",
      [],
    );
    const user = users.find((u) => u.id === auth.sub);
    if (!user) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    res.json({ user: sanitizeUser(user) });
  }),
);

// 4. Portfolio Invest / Withdraw Action
router.post(
  "/portfolio/action",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const auth = await authenticateRequest(req, env);
    if (!auth) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const kind = body.kind;
    const option = String(body.option || "").trim();
    const stockName = body.stockName ? String(body.stockName).trim() : undefined;
    const source = body.source === "savings" ? "savings" : "checking";
    const amount = Math.round((Number(body.amount) || 0) * 100) / 100;

    if ((kind !== "invest" && kind !== "withdraw") || !option || amount <= 0) {
      res.status(400).json({ error: "Invalid transaction request." });
      return;
    }

    const result = await mutateJsonFile<
      UserRecord[],
      { user: ReturnType<typeof sanitizeUser>; message: string }
    >(
      env,
      "authentication/users.json",
      [],
      `portfolio: ${kind} ${option} by ${auth.email || auth.sub}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === auth.sub);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        const user = users[idx];
        if (amount > user[source]) {
          return {
            abort: true,
            status: 400,
            error: `Insufficient ${source} balance.`,
          };
        }

        const nextChecking =
          source === "checking" ? user.checking - amount : user.checking;
        const nextSavings =
          source === "savings" ? user.savings - amount : user.savings;

        let nextFunds = user.funds;
        let nextStocks = user.stockHoldings;
        let title = `Withdrawal · ${option}`;
        let category = "Withdrawal";
        let icon = "bank";
        let msg = `$${amount.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })} withdrawal initiated`;

        const MANAGED_FUND_NAMES = new Set([
          "Tech Growth Fund",
          "Green Energy ETF",
          "Global Index",
          "Bonds",
        ]);

        if (kind === "invest") {
          const userFunds = Array.isArray(user.funds) ? user.funds : [];
          const userStocks = Array.isArray(user.stockHoldings)
            ? user.stockHoldings
            : [];
          const isFund =
            MANAGED_FUND_NAMES.has(option) ||
            userFunds.some((f) => f.name === option);
          if (isFund) {
            const exists = userFunds.some((f) => f.name === option);
            nextFunds = exists
              ? userFunds.map((f) =>
                  f.name === option ? { ...f, value: f.value + amount } : f,
                )
              : [
                  ...userFunds,
                  {
                    name: option,
                    value: amount,
                    returnPct: 0,
                    gains: 0,
                    risk:
                      option === "Bonds"
                        ? "Low"
                        : option === "Tech Growth Fund"
                          ? "High"
                          : "Medium",
                  },
                ];
            title = option;
          } else {
            const exists = userStocks.some((s) => s.symbol === option);
            nextStocks = exists
              ? userStocks.map((s) =>
                  s.symbol === option ? { ...s, value: s.value + amount } : s,
                )
              : [{ symbol: option, name: stockName || option, value: amount }, ...userStocks];
            title = `${option}${stockName ? ` · ${stockName}` : ""}`;
          }
          category = "Investment";
          icon = "trend";
          msg = `$${amount.toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })} invested in ${option}`;
        }

        const txNum = (user.nextTxNum || user.transactions.length) + 1;
        const tx = {
          id: `MY${10000 + txNum}`,
          title,
          category,
          amount: -amount,
          daysAgo: 0,
          icon,
          status: "Completed",
        };

        const updated: UserRecord = {
          ...user,
          checking: Math.round(nextChecking * 100) / 100,
          savings: Math.round(nextSavings * 100) / 100,
          funds: nextFunds,
          stockHoldings: nextStocks,
          nextTxNum: txNum,
          transactions: [tx, ...user.transactions],
        };

        const nextUsers = [...users];
        nextUsers[idx] = updated;
        return {
          data: nextUsers,
          meta: { user: sanitizeUser(updated), message: msg },
        };
      },
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    await recordActivity(env, {
      type: kind,
      actor: auth.email,
      userId: auth.sub,
      userName: result.meta?.user?.name || auth.email,
      summary: result.meta?.message || `${kind} $${amount} (${option})`,
      amount,
      option,
    });

    res.json(result.meta);
  }),
);

// 5. Update Profile Name / Prefs / Notifications
router.patch(
  "/portfolio/profile",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const auth = await authenticateRequest(req, env);
    if (!auth) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const prefsBody =
      body.prefs && typeof body.prefs === "object"
        ? (body.prefs as Record<string, unknown>)
        : null;

    const result = await mutateJsonFile<
      UserRecord[],
      { user: ReturnType<typeof sanitizeUser> }
    >(
      env,
      "authentication/users.json",
      [],
      `profile: update ${auth.email || auth.sub}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === auth.sub);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        const user = users[idx];
        const nextName =
          typeof body.name === "string" && body.name.trim()
            ? body.name.trim().slice(0, 32)
            : user.name;
        const nextPrefs = prefsBody
          ? {
              notif:
                typeof prefsBody.notif === "boolean"
                  ? prefsBody.notif
                  : user.prefs.notif,
              faceId:
                typeof prefsBody.faceId === "boolean"
                  ? prefsBody.faceId
                  : user.prefs.faceId,
              hideBalances:
                typeof prefsBody.hideBalances === "boolean"
                  ? prefsBody.hideBalances
                  : user.prefs.hideBalances,
            }
          : user.prefs;
        const nextRead =
          typeof body.notificationsRead === "boolean"
            ? body.notificationsRead
            : user.notificationsRead;

        const updated: UserRecord = {
          ...user,
          name: nextName,
          prefs: nextPrefs,
          notificationsRead: nextRead,
        };
        const nextUsers = [...users];
        nextUsers[idx] = updated;
        return { data: nextUsers, meta: { user: sanitizeUser(updated) } };
      },
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json(result.meta);
  }),
);

// 6. Get Admin-Controlled Deposit Config
router.get(
  "/deposit-config",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const auth = await authenticateRequest(req, env);
    if (!auth) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }

    const { data: config } = await readJsonFile<DepositConfig>(
      env,
      "admin/config.json",
      {
        updatedAt: new Date().toISOString(),
        options: [],
      },
    );
    res.json(config);
  }),
);

// 7. Queue a Pending Crypto Deposit
router.post(
  "/deposits",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const auth = await authenticateRequest(req, env);
    if (!auth) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const coin = String(body.coin || "").trim().toUpperCase();
    const amount = Math.round((Number(body.amount) || 0) * 100) / 100;

    if (!["BTC", "ETH", "SOL"].includes(coin) || amount <= 0) {
      res
        .status(400)
        .json({ error: "Select BTC, ETH, or SOL and enter a valid amount." });
      return;
    }

    const { data: config } = await readJsonFile<DepositConfig>(
      env,
      "admin/config.json",
      { options: [] },
    );
    const opt = (config.options || []).find(
      (o) => o.symbol === coin && o.enabled !== false,
    );
    if (!opt || !opt.address) {
      res.status(400).json({ error: `${coin} deposits are currently unavailable.` });
      return;
    }

    const depositId = `DEP-${webcrypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const txId = `MY${Math.floor(20000 + Math.random() * 79999)}`;
    let userEmail = auth.email || "";
    let userName = "";
    let sanitizedUpdatedUser: ReturnType<typeof sanitizeUser> | null = null;

    const userRes = await mutateJsonFile<UserRecord[]>(
      env,
      "authentication/users.json",
      [],
      `deposit: pending ${coin} $${amount} for ${auth.email || auth.sub}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === auth.sub);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        const user = users[idx];
        userEmail = user.email;
        userName = user.name;
        const tx = {
          id: txId,
          title: `Deposit · ${coin}`,
          category: "Deposit",
          amount,
          daysAgo: 0,
          icon: "recv",
          status: "Pending",
          depositId,
        };
        const updated: UserRecord = {
          ...user,
          transactions: [tx, ...user.transactions],
        };
        const nextUsers = [...users];
        nextUsers[idx] = updated;
        sanitizedUpdatedUser = sanitizeUser(updated);
        return { data: nextUsers };
      },
    );

    if (userRes.abort) {
      res.status(userRes.status).json({ error: userRes.error });
      return;
    }

    const depositRecord: DepositRecord = {
      id: depositId,
      txId,
      userId: auth.sub,
      userName,
      userEmail,
      coin,
      amount,
      walletAddress: opt.address,
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    await mutateJsonFile<DepositRecord[]>(
      env,
      "admin/deposits.json",
      [],
      `admin: queue deposit ${depositId}`,
      (deposits) => ({ data: [depositRecord, ...deposits] }),
    );

    await recordActivity(env, {
      type: "deposit_request",
      actor: userEmail,
      userId: auth.sub,
      userName,
      summary: `Queued ${coin} deposit of $${amount}`,
      amount,
      option: coin,
    });

    res.status(201).json({ deposit: depositRecord, user: sanitizedUpdatedUser });
  }),
);

// 8. Admin Lock Status
router.get(
  "/admin/status",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const hasEnvPasscode = Boolean(env.ADMIN_PASSCODE && env.ADMIN_PASSCODE.trim());
    const { data: sec } = await readJsonFile<AdminSecurity>(
      env,
      "admin/security.json",
      { claimed: false },
    );
    const adminCheck = await authenticateAdmin(req, env);

    res.json({
      claimed: hasEnvPasscode || Boolean(sec.claimed),
      unlocked: Boolean(adminCheck),
    });
  }),
);

// 9. Admin First-Run Claim
router.post(
  "/admin/claim",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    if (env.ADMIN_PASSCODE && env.ADMIN_PASSCODE.trim()) {
      res.status(409).json({ error: "Admin passcode is already configured." });
      return;
    }

    const auth = await authenticateRequest(req, env);
    const body = (req.body || {}) as Record<string, unknown>;
    const passcode = String(body.passcode || "");
    if (passcode.length < 6) {
      res
        .status(400)
        .json({ error: "Admin passcode must be at least 6 characters." });
      return;
    }

    const { hashHex, saltHex } = await hashPassword(passcode);
    const claimRes = await mutateJsonFile<AdminSecurity>(
      env,
      "admin/security.json",
      { claimed: false },
      "admin: claim standalone access",
      (sec) => {
        if (sec.claimed) {
          return {
            abort: true,
            status: 409,
            error: "Admin access has already been claimed.",
          };
        }
        return {
          data: {
            claimed: true,
            passcodeHash: hashHex,
            passcodeSalt: saltHex,
            claimedBy: auth?.email || "admin",
            claimedAt: new Date().toISOString(),
          },
        };
      },
    );

    if (claimRes.abort) {
      res.status(claimRes.status).json({ error: claimRes.error });
      return;
    }

    const adminToken = await signToken(
      { sub: "admin", role: "admin", exp: Date.now() + 2 * 60 * 60 * 1000 },
      env.SESSION_SECRET,
    );
    res.json({ adminToken });
  }),
);

// 10. Admin Unlock
router.post(
  "/admin/unlock",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const body = (req.body || {}) as Record<string, unknown>;
    const passcode = String(body.passcode || "");
    if (!passcode) {
      res.status(400).json({ error: "Admin passcode is required." });
      return;
    }

    let valid = false;
    if (env.ADMIN_PASSCODE && env.ADMIN_PASSCODE.trim()) {
      valid = timingSafeEqual(passcode, env.ADMIN_PASSCODE.trim());
    } else {
      const { data: sec } = await readJsonFile<AdminSecurity>(
        env,
        "admin/security.json",
        { claimed: false },
      );
      if (!sec.claimed || !sec.passcodeHash || !sec.passcodeSalt) {
        res.status(400).json({ error: "Admin passcode not set yet." });
        return;
      }
      const { hashHex } = await hashPassword(passcode, sec.passcodeSalt);
      valid = timingSafeEqual(hashHex, sec.passcodeHash);
    }

    if (!valid) {
      res.status(401).json({ error: "Invalid admin passcode." });
      return;
    }

    const adminToken = await signToken(
      { sub: "admin", role: "admin", exp: Date.now() + 2 * 60 * 60 * 1000 },
      env.SESSION_SECRET,
    );
    res.json({ adminToken });
  }),
);

// 11. Admin Overview
router.get(
  "/admin/overview",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const [{ data: config }, { data: deposits }, { data: users }, { data: activities }, { data: transferSessions }] =
      await Promise.all([
        readJsonFile<DepositConfig>(env, "admin/config.json", { options: [] }),
        readJsonFile<DepositRecord[]>(env, "admin/deposits.json", []),
        readJsonFile<UserRecord[]>(env, "authentication/users.json", []),
        readJsonFile<unknown[]>(env, "admin/activities.json", []),
        readJsonFile<unknown[]>(env, "admin/transfer-sessions.json", []),
      ]);

    res.json({
      config,
      deposits,
      users: users.map(sanitizeUser),
      activities: Array.isArray(activities) ? activities : [],
      activeSessions: Array.from(liveSessions.values()),
    });
  }),
);

// 12. Admin Update Deposit Wallets & Options
router.put(
  "/admin/config",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const rawOptions = Array.isArray(body.options)
      ? (body.options as Array<Record<string, unknown>>)
      : [];
    const allowedSymbols = ["BTC", "SOL", "USDT"];
    const normalized = allowedSymbols.map((sym) => {
      const match =
        rawOptions.find((o) => String(o.symbol || "").toUpperCase() === sym) ||
        {};
      return {
        symbol: sym,
        label:
          String(match.label || "").trim() ||
          (sym === "BTC" ? "Bitcoin" : sym === "ETH" ? "Ethereum" : "Solana"),
        network:
          String(match.network || "").trim() ||
          (sym === "BTC"
            ? "Bitcoin Network"
            : sym === "ETH"
              ? "Ethereum (ERC-20)"
              : "Solana Mainnet"),
        address: String(match.address || "").trim(),
        enabled: match.enabled !== false,
      };
    });

    const nextConfig: DepositConfig = {
      updatedAt: new Date().toISOString(),
      options: normalized,
    };

    await mutateJsonFile<DepositConfig>(
      env,
      "admin/config.json",
      nextConfig,
      "admin: update deposit wallets",
      () => ({ data: nextConfig }),
    );

    await recordActivity(env, {
      type: "admin_config",
      actor: "admin",
      summary: "Updated deposit wallet addresses & options",
    });

    res.json({ config: nextConfig });
  }),
);

// 13. Admin Approve / Reject Pending Deposit
router.post(
  "/admin/deposits/:depositId/decision",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const depositId = decodeURIComponent(String(req.params["depositId"] || ""));
    const body = (req.body || {}) as Record<string, unknown>;
    const decision = body.decision;
    if (decision !== "approved" && decision !== "rejected") {
      res.status(400).json({ error: "Decision must be approved or rejected." });
      return;
    }

    let targetDeposit: DepositRecord | null = null;
    const depRes = await mutateJsonFile<DepositRecord[]>(
      env,
      "admin/deposits.json",
      [],
      `admin: ${decision} deposit ${depositId}`,
      (deposits) => {
        const idx = deposits.findIndex((d) => d.id === depositId);
        if (idx === -1) return { abort: true, status: 404, error: "Deposit not found." };
        const current = deposits[idx];
        if (current.status !== "pending") {
          return { abort: true, status: 400, error: "Deposit already processed." };
        }
        const updated: DepositRecord = {
          ...current,
          status: decision,
          reviewedAt: new Date().toISOString(),
        };
        targetDeposit = updated;
        const next = [...deposits];
        next[idx] = updated;
        return { data: next };
      },
    );

    if (depRes.abort) {
      res.status(depRes.status).json({ error: depRes.error });
      return;
    }

    const settled = targetDeposit as DepositRecord | null;
    if (settled) {
      await mutateJsonFile<UserRecord[]>(
        env,
        "authentication/users.json",
        [],
        `admin: settle ${decision} deposit ${depositId}`,
        (users) => {
          const uIdx = users.findIndex((u) => u.id === settled.userId);
          if (uIdx === -1) return { data: users };
          const u = users[uIdx];
          const nextChecking =
            decision === "approved"
              ? Math.round((u.checking + settled.amount) * 100) / 100
              : u.checking;
          const nextTxs = (u.transactions || []).map((t) =>
            t.depositId === depositId || t.id === settled.txId
              ? {
                  ...t,
                  status: decision === "approved" ? "Completed" : "Rejected",
                  amount: decision === "approved" ? settled.amount : t.amount,
                }
              : t,
          );
          const nextUsers = [...users];
          nextUsers[uIdx] = { ...u, checking: nextChecking, transactions: nextTxs };
          return { data: nextUsers };
        },
      );

      await recordActivity(env, {
        type: "admin_deposit_decision",
        actor: "admin",
        userId: settled.userId,
        userName: settled.userName,
        summary: `Admin ${decision} ${settled.coin} deposit ($${settled.amount}) for ${settled.userEmail}`,
        amount: settled.amount,
      });
    }

    res.json({ deposit: settled });
  }),
);

// 14. Admin Update User Balances / Status / Profile
router.patch(
  "/admin/users/:userId",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const targetUserId = decodeURIComponent(String(req.params["userId"] || ""));
    const body = (req.body || {}) as Record<string, unknown>;

    const result = await mutateJsonFile<
      UserRecord[],
      { user: ReturnType<typeof sanitizeUser> }
    >(
      env,
      "authentication/users.json",
      [],
      `admin: update user ${targetUserId}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === targetUserId);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        const u = users[idx];
        const updated: UserRecord = {
          ...u,
          name:
            typeof body.name === "string" && body.name.trim()
              ? body.name.trim().slice(0, 64)
              : u.name,
          country:
            typeof body.country === "string" && body.country.trim()
              ? body.country.trim().slice(0, 64)
              : u.country,
          phone:
            typeof body.phone === "string" && body.phone.trim()
              ? body.phone.trim().slice(0, 32)
              : u.phone,
          checking:
            typeof body.checking === "number" && body.checking >= 0
              ? Math.round(body.checking * 100) / 100
              : u.checking,
          savings:
            typeof body.savings === "number" && body.savings >= 0
              ? Math.round(body.savings * 100) / 100
              : u.savings,
          totalReturns:
            typeof body.totalReturns === "number" && body.totalReturns >= 0
              ? Math.round(body.totalReturns * 100) / 100
              : u.totalReturns,
          status:
            body.status === "suspended" || body.status === "active"
              ? body.status
              : u.status,
        };
        const next = [...users];
        next[idx] = updated;
        return { data: next, meta: { user: sanitizeUser(updated) } };
      },
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    await recordActivity(env, {
      type: "admin_user_update",
      actor: "admin",
      userId: targetUserId,
      userName: result.meta?.user?.name || targetUserId,
      summary: body.reason
        ? `Admin updated ${result.meta?.user?.email}: ${String(body.reason)}`
        : `Admin updated account for ${result.meta?.user?.email || targetUserId} (Checking: $${result.meta?.user?.checking}, Savings: $${result.meta?.user?.savings}, Returns: $${result.meta?.user?.totalReturns}, Status: ${result.meta?.user?.status})`,
    });

    res.json(result.meta);
  }),
);

// Delete User
router.delete(
  "/admin/users/:userId",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const targetUserId = decodeURIComponent(String(req.params["userId"] || ""));
    let removedUser: UserRecord | null = null;
    const result = await mutateJsonFile<UserRecord[]>(
      env,
      "authentication/users.json",
      [],
      `admin: delete user ${targetUserId}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === targetUserId);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        removedUser = users[idx];
        return { data: users.filter((u) => u.id !== targetUserId) };
      },
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    const removed = removedUser as UserRecord | null;
    await recordActivity(env, {
      type: "admin_user_delete",
      actor: "admin",
      userId: targetUserId,
      userName: removed?.name || targetUserId,
      summary: `Admin deleted account ${removed?.email || targetUserId}`,
    });

    res.json({ ok: true, deletedId: targetUserId });
  }),
);

// 15. Admin History Management (Add)
router.post(
  "/admin/users/:userId/transactions",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const targetUserId = decodeURIComponent(String(req.params["userId"] || ""));
    const body = (req.body || {}) as Record<string, unknown>;
    const title = String(body.title || "").trim();
    const category = ["Investment", "Deposit", "Dividend", "Withdrawal"].includes(
      String(body.category || ""),
    )
      ? String(body.category)
      : "Deposit";
    const amount = Math.round((Number(body.amount) || 0) * 100) / 100;
    const status = ["Completed", "Pending", "Rejected"].includes(
      String(body.status || ""),
    )
      ? String(body.status)
      : "Completed";
    const daysAgo = Math.max(0, Math.floor(Number(body.daysAgo) || 0));
    const adjustChecking = Boolean(body.adjustChecking);

    if (!title) {
      res.status(400).json({ error: "Transaction title is required." });
      return;
    }

    const result = await mutateJsonFile<
      UserRecord[],
      {
        user: ReturnType<typeof sanitizeUser>;
        transaction: UserRecord["transactions"][number];
      }
    >(
      env,
      "authentication/users.json",
      [],
      `admin: add history for ${targetUserId}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === targetUserId);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        const u = users[idx];
        const txNum = (u.nextTxNum || (u.transactions || []).length) + 1;
        const createdTx = {
          id: `MY${10000 + txNum}`,
          title,
          category,
          amount,
          daysAgo,
          icon: iconForCategory(category),
          status,
        };
        const nextChecking = adjustChecking
          ? Math.max(0, Math.round(((u.checking || 0) + amount) * 100) / 100)
          : u.checking;
        const updated: UserRecord = {
          ...u,
          checking: nextChecking,
          nextTxNum: txNum,
          transactions: [createdTx, ...(u.transactions || [])],
        };
        const next = [...users];
        next[idx] = updated;
        return {
          data: next,
          meta: { user: sanitizeUser(updated), transaction: createdTx },
        };
      },
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    await recordActivity(env, {
      type: "admin_history_add",
      actor: "admin",
      userId: targetUserId,
      userName: result.meta?.user?.name || targetUserId,
      summary: `Admin added history "${title}" (${amount >= 0 ? "+" : ""}$${amount}, ${status}) for ${result.meta?.user?.email}`,
      amount,
    });

    res.status(201).json(result.meta);
  }),
);

// Clear User Transactions
router.delete(
  "/admin/users/:userId/transactions",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const targetUserId = decodeURIComponent(String(req.params["userId"] || ""));
    const result = await mutateJsonFile<
      UserRecord[],
      { user: ReturnType<typeof sanitizeUser> }
    >(
      env,
      "authentication/users.json",
      [],
      `admin: clear history for ${targetUserId}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === targetUserId);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        const u = users[idx];
        const updated: UserRecord = { ...u, nextTxNum: 0, transactions: [] };
        const next = [...users];
        next[idx] = updated;
        return { data: next, meta: { user: sanitizeUser(updated) } };
      },
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    await recordActivity(env, {
      type: "admin_history_clear",
      actor: "admin",
      userId: targetUserId,
      userName: result.meta?.user?.name || targetUserId,
      summary: `Admin cleared all history for ${result.meta?.user?.email || targetUserId}`,
    });

    res.json(result.meta);
  }),
);

// 16. Admin History Single Item (Edit)
router.patch(
  "/admin/users/:userId/transactions/:txId",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const targetUserId = decodeURIComponent(String(req.params["userId"] || ""));
    const targetTxId = decodeURIComponent(String(req.params["txId"] || ""));
    const body = (req.body || {}) as Record<string, unknown>;

    const result = await mutateJsonFile<
      UserRecord[],
      { user: ReturnType<typeof sanitizeUser> }
    >(
      env,
      "authentication/users.json",
      [],
      `admin: edit history ${targetTxId} for ${targetUserId}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === targetUserId);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        const u = users[idx];
        const existingTxs = Array.isArray(u.transactions) ? u.transactions : [];
        if (!existingTxs.some((t) => t.id === targetTxId)) {
          return { abort: true, status: 404, error: "Transaction not found." };
        }
        const nextTxs = existingTxs.map((t) => {
          if (t.id !== targetTxId) return t;
          const nextCat = ["Investment", "Deposit", "Dividend", "Withdrawal"].includes(
            String(body.category || ""),
          )
            ? String(body.category)
            : t.category;
          return {
            ...t,
            title:
              typeof body.title === "string" && body.title.trim()
                ? body.title.trim()
                : t.title,
            category: nextCat,
            icon: iconForCategory(nextCat),
            amount:
              typeof body.amount === "number" && Number.isFinite(body.amount)
                ? Math.round(body.amount * 100) / 100
                : t.amount,
            status: ["Completed", "Pending", "Rejected"].includes(
              String(body.status || ""),
            )
              ? String(body.status)
              : t.status,
            daysAgo:
              typeof body.daysAgo === "number" && Number.isFinite(body.daysAgo)
                ? Math.max(0, Math.floor(body.daysAgo))
                : t.daysAgo,
          };
        });
        const updated: UserRecord = { ...u, transactions: nextTxs };
        const next = [...users];
        next[idx] = updated;
        return { data: next, meta: { user: sanitizeUser(updated) } };
      },
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    await recordActivity(env, {
      type: "admin_history_edit",
      actor: "admin",
      userId: targetUserId,
      userName: result.meta?.user?.name || targetUserId,
      summary: `Admin edited transaction ${targetTxId} for ${result.meta?.user?.email || targetUserId}`,
    });

    res.json(result.meta);
  }),
);

// Delete Single Transaction
router.delete(
  "/admin/users/:userId/transactions/:txId",
  asyncHandler(async (req, res) => {
    const env = getWorkerEnv();
    const admin = await authenticateAdmin(req, env);
    if (!admin) {
      res.status(403).json({ error: "Admin authorization required." });
      return;
    }

    const targetUserId = decodeURIComponent(String(req.params["userId"] || ""));
    const targetTxId = decodeURIComponent(String(req.params["txId"] || ""));

    const result = await mutateJsonFile<
      UserRecord[],
      { user: ReturnType<typeof sanitizeUser> }
    >(
      env,
      "authentication/users.json",
      [],
      `admin: delete history ${targetTxId} for ${targetUserId}`,
      (users) => {
        const idx = users.findIndex((u) => u.id === targetUserId);
        if (idx === -1) return { abort: true, status: 404, error: "User not found." };
        const u = users[idx];
        const updated: UserRecord = {
          ...u,
          transactions: (u.transactions || []).filter((t) => t.id !== targetTxId),
        };
        const next = [...users];
        next[idx] = updated;
        return { data: next, meta: { user: sanitizeUser(updated) } };
      },
    );

    if (result.abort) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    await recordActivity(env, {
      type: "admin_history_delete",
      actor: "admin",
      userId: targetUserId,
      userName: result.meta?.user?.name || targetUserId,
      summary: `Admin deleted transaction ${targetTxId} for ${result.meta?.user?.email || targetUserId}`,
    });

    res.json(result.meta);
  }),
);

export default router;
