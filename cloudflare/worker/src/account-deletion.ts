import { authError, digest, verifiedSessionClaims, type AuthEnv } from "./auth";

type Receipt = {
  request_id: string;
  requested_at: string;
  due_at: string;
  status: "pending";
};

function confirmed(body: Record<string, unknown>) {
  if (
    body.confirmation !== "DELETE" ||
    Object.keys(body).some((key) =>
      !["confirmation", "apple_code", "apple_nonce"].includes(key),
    )
  ) return false;
  if (!("apple_code" in body || "apple_nonce" in body)) return true;
  return typeof body.apple_code === "string" && !!body.apple_code.trim() &&
    typeof body.apple_nonce === "string" && !!body.apple_nonce.trim();
}

/** Only a signed first-party session can request deletion of its own account. */
export async function accountDeletionRoute(
  req: Request,
  env: AuthEnv,
  body: Record<string, unknown>,
  beforeSubmit?: (userId: string) => Promise<Response | null>,
): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname !== "/api/auth/account-deletion") return null;
  if (req.method !== "POST") return authError("Method not allowed", 405);
  if (req.headers.has("Cookie") || req.headers.has("Origin"))
    return authError("Use the mobile app to request deletion", 403);
  if (
    url.searchParams.get("client_type") !== "mobile" ||
    url.searchParams.size !== 1 ||
    !/^application\/json(?:\s*;|$)/i.test(req.headers.get("Content-Type") ?? "") ||
    !confirmed(body)
  ) return authError("Invalid account deletion confirmation", 400);

  const claims = await verifiedSessionClaims(req, env);
  if (!claims) return authError("Invalid session", 401);
  const sessionDigest = await digest(claims.sid);
  try {
    const active = await env.DB.prepare(
      `SELECT EXISTS (SELECT 1 FROM tt_auth_providers WHERE user_id=?2 AND provider='apple') AS apple
         FROM tt_auth_sessions WHERE id=?1 AND user_id=?2 AND expires_at>unixepoch()
         AND NOT EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=?2)`,
    ).bind(claims.sid, claims.sub).first<{ apple: number }>();
    let pending: Receipt | null = null;
    if (active) {
      if (active.apple && !beforeSubmit)
        return authError("Apple authorization required", 403);
      const error = await beforeSubmit?.(claims.sub);
      if (error) return error;
      // Recheck after provider revocation. The insert trigger freezes the account
      // in this same transaction, including sessions issued by concurrent logins.
      pending = await env.DB.prepare(
        `INSERT INTO tt_account_deletion_requests(request_id,user_id,session_digest)
           SELECT ?,user_id,? FROM tt_auth_sessions WHERE id=? AND user_id=? AND expires_at>unixepoch()
           ON CONFLICT(user_id) DO NOTHING RETURNING request_id,requested_at,due_at,status`,
      ).bind(crypto.randomUUID(), sessionDigest, claims.sid, claims.sub).first<Receipt>();
    }
    // The initiating session can recover a lost receipt until its signed JWT
    // expires. No revoked session can create a job or read another receipt.
    pending ??= await env.DB.prepare(
      `SELECT request_id,requested_at,due_at,status FROM tt_account_deletion_requests
         WHERE user_id=? AND session_digest=? AND status='pending'`,
    ).bind(claims.sub, sessionDigest).first<Receipt>();
    if (!pending) return authError("Invalid session", 401);
    return Response.json({ ok: true, ...pending }, {
      status: 202,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return authError("Account deletion temporarily unavailable", 503);
  }
}
