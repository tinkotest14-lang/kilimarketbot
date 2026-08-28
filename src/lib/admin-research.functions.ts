import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { ADMIN_EMAIL } from "@/integrations/supabase/client";

const scrypt = promisify(scryptCallback);
const RESEARCH_CREDENTIAL_NAME = "Primary Admin Research Key";

function assertAdmin(context: any) {
  if (context?.claims?.email !== ADMIN_EMAIL) throw new Error("Unauthorized: Admin authentication required");
}

function formatError(error: any, operation: string) {
  const code = error?.code ?? error?.status ?? "UNKNOWN";
  const message = error?.message ?? String(error ?? "Unknown error");
  return `${operation} failed. Code: ${code}. Message: ${message}`;
}

async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const derivedKey = (await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 })) as Buffer;
  return `scrypt$16384$8$1$${salt.toString("base64url")}$${derivedKey.toString("base64url")}`;
}

async function verifyPassword(password: string, storedHash: string) {
  const [algorithm, n, r, p, saltText, keyText] = storedHash.split("$");
  if (algorithm !== "scrypt" || !n || !r || !p || !saltText || !keyText) return false;
  const expected = Buffer.from(keyText, "base64url");
  const actual = (await scrypt(password, Buffer.from(saltText, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  })) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function initializeCredential() {
  const password = process.env.ADMIN_RESEARCH_PASSWORD;
  if (!password) throw new Error("Admin research credential is not initialized: ADMIN_RESEARCH_PASSWORD is missing on the server");

  const passwordHash = await hashPassword(password);
  const existing = await supabaseAdmin
    .from("admin_research_credentials")
    .select("id")
    .eq("active", true)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (existing.error) throw new Error(formatError(existing.error, "load active research credential"));

  const result = existing.data
    ? await supabaseAdmin.from("admin_research_credentials").update({ name: RESEARCH_CREDENTIAL_NAME, password_hash: passwordHash, active: true, updated_at: new Date().toISOString() }).eq("id", existing.data.id)
    : await supabaseAdmin.from("admin_research_credentials").insert({ name: RESEARCH_CREDENTIAL_NAME, password_hash: passwordHash, active: true });
  if (result.error) throw new Error(formatError(result.error, "initialize research credential"));
}

async function getResearchSnapshot(userId: string) {
  const [userResult, manualResult, botResult, subscriptionResult, topupResult, withdrawalResult] = await Promise.all([
    supabaseAdmin.from("users").select("*").eq("id", userId).single(),
    supabaseAdmin.from("manual_trades").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
    supabaseAdmin.from("bot_trades").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
    supabaseAdmin.from("subscription_requests").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
    supabaseAdmin.from("topups").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
    supabaseAdmin.from("withdrawals").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
  ]);
  if (userResult.error) throw new Error(formatError(userResult.error, `load researched user ${userId}`));
  for (const [name, result] of [["manual trades", manualResult], ["bot trades", botResult], ["subscription requests", subscriptionResult], ["topups", topupResult], ["withdrawals", withdrawalResult]] as const) {
    if (result.error) throw new Error(formatError(result.error, `load ${name} for ${userId}`));
  }
  return {
    user: userResult.data,
    manualTrades: manualResult.data ?? [],
    botTrades: botResult.data ?? [],
    subscriptionRequests: subscriptionResult.data ?? [],
    topups: topupResult.data ?? [],
    withdrawals: withdrawalResult.data ?? [],
  };
}

export const enterAdminResearchMode = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as any;
    if (!value || typeof value.email !== "string" || typeof value.password !== "string") throw new Error("Email and research password are required");
    return { email: value.email.trim().toLowerCase(), password: value.password };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    await initializeCredential();
    const credential = await supabaseAdmin.from("admin_research_credentials").select("password_hash").eq("name", RESEARCH_CREDENTIAL_NAME).eq("active", true).maybeSingle();
    if (credential.error) throw new Error(formatError(credential.error, "load research credential"));
    if (!credential.data || !(await verifyPassword(data.password, credential.data.password_hash))) throw new Error("Research password verification failed");

    const target = await supabaseAdmin.from("users").select("id, email").eq("email", data.email).maybeSingle();
    if (target.error) throw new Error(formatError(target.error, `find researched user ${data.email}`));
    if (!target.data) throw new Error(`No existing user account found for ${data.email}`);
    return { ...(await getResearchSnapshot(target.data.id)), userId: target.data.id };
  });

export const refreshAdminResearchMode = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as any;
    if (!value || typeof value.userId !== "string") throw new Error("Research user ID is required");
    return { userId: value.userId };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    return { ...(await getResearchSnapshot(data.userId)), userId: data.userId };
  });

export const adminResearchAddBalance = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as any;
    const amount = Number(value?.amount);
    if (!value || typeof value.userId !== "string" || !Number.isFinite(amount)) throw new Error("Research user ID and numeric amount are required");
    return { userId: value.userId, amount };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    const current = await supabaseAdmin.from("users").select("balance").eq("id", data.userId).single();
    if (current.error) throw new Error(formatError(current.error, `load balance for ${data.userId}`));
    const balance = Number(current.data.balance ?? 0) + data.amount;
    const updated = await supabaseAdmin.from("users").update({ balance }).eq("id", data.userId).select("id, balance").single();
    if (updated.error) throw new Error(formatError(updated.error, `update balance for ${data.userId}`));
    return { ok: true, ...updated.data };
  });

export const adminResearchSetBalance = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as any;
    const balance = Number(value?.balance);
    if (!value || typeof value.userId !== "string" || !Number.isFinite(balance)) throw new Error("Research user ID and numeric balance are required");
    return { userId: value.userId, balance };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    const updated = await supabaseAdmin.from("users").update({ balance: data.balance }).eq("id", data.userId).select("id, balance").single();
    if (updated.error) throw new Error(formatError(updated.error, `set balance for ${data.userId}`));
    return { ok: true, ...updated.data };
  });

export const adminResearchCreatePaymentRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as any;
    const amount = Number(value?.amount);
    if (!value || typeof value.userId !== "string" || !["subscription", "topup", "withdraw"].includes(value.type) || !Number.isFinite(amount) || amount <= 0) throw new Error("Research payment request is invalid");
    return { userId: value.userId, type: value.type, amount, network: String(value.network ?? ""), address: value.address ? String(value.address) : null, subscriptionPlan: value.subscriptionPlan ? String(value.subscriptionPlan) : null };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    const user = await supabaseAdmin.from("users").select("id, email").eq("id", data.userId).single();
    if (user.error) throw new Error(formatError(user.error, `load payment owner ${data.userId}`));
    const table = data.type === "subscription" ? "subscription_requests" : data.type === "topup" ? "topups" : "withdrawals";
    const payload: any = { user_id: data.userId, user_email: user.data.email, amount: data.amount, network: data.network, status: "pending", created_at: new Date().toISOString() };
    if (data.type === "subscription") payload.subscription_plan = data.subscriptionPlan ?? "Pro Bot";
    if (data.type === "withdraw") payload.address = data.address;
    const inserted = await supabaseAdmin.from(table).insert(payload).select("*").single();
    if (inserted.error) throw new Error(formatError(inserted.error, `insert ${table} for ${data.userId}`));
    if (data.type === "subscription") {
      const updated = await supabaseAdmin.from("users").update({ subscribed: false, subscription_status: "pending", subscription_plan: data.subscriptionPlan ?? "Pro Bot", subscription_amount: data.amount, subscription_network: data.network }).eq("id", data.userId);
      if (updated.error) throw new Error(formatError(updated.error, `update subscription for ${data.userId}`));
    }
    return { ok: true, request: inserted.data };
  });

export const adminResearchCreateTrade = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as any;
    const dir = Number(value?.dir);
    const lots = Number(value?.lots);
    const entryPrice = Number(value?.entryPrice);
    if (!value || typeof value.userId !== "string" || typeof value.symbol !== "string" || ![1, -1].includes(dir) || !Number.isFinite(lots) || lots <= 0 || !Number.isFinite(entryPrice) || entryPrice <= 0) {
      throw new Error("Research trade input is invalid");
    }
    return { userId: value.userId, symbol: value.symbol, dir, lots, entryPrice, outcomeMode: value.outcomeMode ?? "normal" };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    const userResult = await supabaseAdmin.from("users").select("id, email, trading_outcome_mode").eq("id", data.userId).single();
    if (userResult.error) throw new Error(formatError(userResult.error, `load trade owner ${data.userId}`));
    const inserted = await supabaseAdmin.from("manual_trades").insert({
      user_id: data.userId,
      user_email: userResult.data.email,
      symbol: data.symbol,
      dir: data.dir,
      lots: data.lots,
      entry_price: data.entryPrice,
      status: "open",
      trade_type: "manual",
      outcome_mode: data.outcomeMode ?? userResult.data.trading_outcome_mode ?? "normal",
      opened_at: new Date().toISOString(),
    }).select("*").single();
    if (inserted.error) throw new Error(formatError(inserted.error, `insert manual trade for ${data.userId}`));
    return { ok: true, trade: inserted.data };
  });

export const adminResearchCreateBotTrade = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as any;
    const dir = Number(value?.dir);
    const lots = Number(value?.lots);
    const entryPrice = Number(value?.entryPrice);
    if (!value || typeof value.userId !== "string" || typeof value.symbol !== "string" || ![1, -1].includes(dir) || !Number.isFinite(lots) || lots <= 0 || !Number.isFinite(entryPrice) || entryPrice <= 0) throw new Error("Research bot trade input is invalid");
    return { userId: value.userId, symbol: value.symbol, dir, lots, entryPrice, outcomeMode: value.outcomeMode ?? "normal" };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    const user = await supabaseAdmin.from("users").select("email").eq("id", data.userId).single();
    if (user.error) throw new Error(formatError(user.error, `load bot trade owner ${data.userId}`));
    const inserted = await supabaseAdmin.from("bot_trades").insert({ user_id: data.userId, user_email: user.data.email, symbol: data.symbol, side: data.dir === 1 ? "buy" : "sell", volume: data.lots, entry_price: data.entryPrice, status: "open", trade_type: "bot", outcome_mode: data.outcomeMode, opened_at: new Date().toISOString() }).select("*").single();
    if (inserted.error) throw new Error(formatError(inserted.error, `insert bot trade for ${data.userId}`));
    return { ok: true, trade: inserted.data };
  });

export const adminResearchCloseTrade = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as any;
    if (!value || typeof value.userId !== "string" || typeof value.tradeId !== "string" || !["manual", "bot"].includes(value.type)) throw new Error("Research trade close input is invalid");
    return { userId: value.userId, tradeId: value.tradeId, type: value.type, exitPrice: Number(value.exitPrice), pnl: Number(value.pnl), closedAt: String(value.closedAt) };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    const table = data.type === "bot" ? "bot_trades" : "manual_trades";
    const updated = await supabaseAdmin.from(table).update({ exit_price: data.exitPrice, pnl: data.pnl, status: "closed", closed_at: data.closedAt }).eq("id", data.tradeId).eq("user_id", data.userId).select("id, user_id, status").single();
    if (updated.error) throw new Error(formatError(updated.error, `close ${table} ${data.tradeId} for ${data.userId}`));
    return { ok: true, trade: updated.data };
  });