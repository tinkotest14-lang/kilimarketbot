import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { ADMIN_EMAIL } from "@/integrations/supabase/client";

const IMPERSONATION_TTL_MS = 30 * 60 * 1000;

function assertAdmin(context: any) {
  if (context.claims?.email !== ADMIN_EMAIL) throw new Error("Unauthorized");
  if (process.env.ADMIN_IMPERSONATION_ENABLED === "false") throw new Error("Test-user impersonation is disabled");
}

async function writeAudit(context: any, action: string, targetUserId: string, sessionId?: string) {
  const result = await (supabaseAdmin as any).from("impersonation_audit_log").insert({
    admin_id: context.userId,
    target_user_id: targetUserId,
    action,
    session_id: sessionId ?? context.userId,
  });
  if (result.error && result.error.code !== "42P01") console.warn("Impersonation audit failed:", result.error.message);
}

async function loadSession(adminKey: string) {
  const result = await (supabaseAdmin as any)
    .from("impersonation_sessions")
    .select("original_admin_id, impersonated_user_id, target_name, session_id, started_at, expires_at")
    .eq("admin_key", adminKey)
    .maybeSingle();
  if (result.error && result.error.code !== "42P01") throw new Error("Impersonation session could not be loaded");
  if (!result.data) return null;
  return {
    originalAdminId: result.data.original_admin_id,
    impersonatedUserId: result.data.impersonated_user_id,
    targetName: result.data.target_name,
    sessionId: result.data.session_id,
    startedAt: result.data.started_at,
    expiresAt: result.data.expires_at,
  };
}

async function removeSession(adminKey: string) {
  await (supabaseAdmin as any).from("impersonation_sessions").delete().eq("admin_key", adminKey);
}

export const startImpersonation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const value = input as { targetUserId?: unknown };
    if (!value || typeof value.targetUserId !== "string" || value.targetUserId.length === 0) throw new Error("Invalid target user");
    return { targetUserId: value.targetUserId };
  })
  .handler(async ({ data, context }) => {
    assertAdmin(context);
    const target = await (supabaseAdmin as any).from("users").select("id, email").eq("id", data.targetUserId).maybeSingle();
    if (target.error) throw new Error("Could not verify target user");
    if (!target.data) throw new Error("Target user does not exist");

    const startedAt = new Date();
    const session = {
      originalAdminId: context.userId,
      impersonatedUserId: target.data.id,
      targetName: target.data.email ?? target.data.id,
      sessionId: randomUUID(),
      startedAt: startedAt.toISOString(),
      expiresAt: new Date(startedAt.getTime() + IMPERSONATION_TTL_MS).toISOString(),
    };
    const saved = await (supabaseAdmin as any).from("impersonation_sessions").upsert({
      admin_key: context.userId,
      original_admin_id: context.userId,
      impersonated_user_id: target.data.id,
      target_name: session.targetName,
      session_id: session.sessionId,
      started_at: session.startedAt,
      expires_at: session.expiresAt,
    }, { onConflict: "admin_key" });
    if (saved.error) throw new Error("Impersonation session could not be created");
    await writeAudit(context, "impersonation_started", target.data.id, session.sessionId);
    return session;
  });

export const getImpersonation = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    assertAdmin(context);
    const session = await loadSession(context.userId);
    if (!session) return null;
    if (Date.now() >= Date.parse(session.expiresAt)) {
      await removeSession(context.userId);
      await writeAudit(context, "impersonation_expired", session.impersonatedUserId, session.sessionId);
      return { expired: true };
    }
    return session;
  });

export const endImpersonation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    assertAdmin(context);
    const session = await loadSession(context.userId);
    if (session) {
      await removeSession(context.userId);
      await writeAudit(context, "impersonation_ended", session.impersonatedUserId, session.sessionId);
    }
    return { ended: true };
  });

export const getImpersonatedAccountSnapshot = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    assertAdmin(context);
    const session = await loadSession(context.userId);
    if (!session) return null;
    if (Date.now() >= Date.parse(session.expiresAt)) {
      await removeSession(context.userId);
      await writeAudit(context, "impersonation_expired", session.impersonatedUserId, session.sessionId);
      return { expired: true };
    }

    const [userResult, tradesResult, manualTradesResult, sessionsResult, subscriptionResult, topupsResult, withdrawalsResult] = await Promise.all([
      (supabaseAdmin as any).from("users").select("*").eq("id", session.impersonatedUserId).maybeSingle(),
      (supabaseAdmin as any).from("bot_trades").select("*").eq("user_id", session.impersonatedUserId).order("created_at", { ascending: false }).limit(500),
      (supabaseAdmin as any).from("manual_trades").select("*").eq("user_id", session.impersonatedUserId).order("created_at", { ascending: false }).limit(500),
      (supabaseAdmin as any).from("bot_sessions").select("*").eq("user_id", session.impersonatedUserId).order("started_at", { ascending: false }).limit(100),
      (supabaseAdmin as any).from("subscription_requests").select("*").eq("user_id", session.impersonatedUserId).order("created_at", { ascending: false }).limit(100),
      (supabaseAdmin as any).from("topups").select("*").eq("user_id", session.impersonatedUserId).order("created_at", { ascending: false }).limit(100),
      (supabaseAdmin as any).from("withdrawals").select("*").eq("user_id", session.impersonatedUserId).order("created_at", { ascending: false }).limit(100),
    ]);
    if (userResult.error || !userResult.data) throw new Error("Impersonated user data could not be loaded");
    if (tradesResult.error || manualTradesResult.error || sessionsResult.error || subscriptionResult.error || topupsResult.error || withdrawalsResult.error) {
      throw new Error("Some impersonated user data could not be loaded");
    }

    return {
      session,
      user: userResult.data,
      trades: [...(tradesResult.data ?? []), ...(manualTradesResult.data ?? [])],
      botSessions: sessionsResult.data ?? [],
      subscriptionRequests: subscriptionResult.data ?? [],
      topups: topupsResult.data ?? [],
      withdrawals: withdrawalsResult.data ?? [],
    };
  });