import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT } from "jose";
import { authError, digest, issueSession, type AuthEnv } from "./auth";
import { emailKey, resolveSocial, type LegacyEnv } from "./auth-oauth";

const issuer = "https://appleid.apple.com";
const appleKeys = createRemoteJWKSet(new URL(issuer + "/auth/keys"), { timeoutDuration: 5000 });
type Input = Record<string, unknown>;

export function appleClientID(env: AuthEnv) {
  return env.APPLE_KEY_ID && env.APPLE_TEAM_ID && env.APPLE_PRIVATE_KEY
    ? env.APPLE_CLIENT_ID : undefined;
}

// Exchange a single-use native grant. Never trust a client-supplied subject or email.
async function exchange(env: AuthEnv, input: Input) {
  const clientID = appleClientID(env);
  if (!clientID) return authError("apple_unavailable", 503);
  const { apple_code: code, apple_nonce: verifier } = input;
  if (typeof code !== "string" || !code || code.length > 2048 ||
      typeof verifier !== "string" || !/^[\w-]{43}$/.test(verifier))
    return authError("invalid_apple_grant", 400);

  try {
    const key = await importPKCS8(env.APPLE_PRIVATE_KEY!.replace(/\\n/g, "\n"), "ES256");
    const secret = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: env.APPLE_KEY_ID })
      .setIssuer(env.APPLE_TEAM_ID!).setSubject(clientID).setAudience(issuer)
      .setIssuedAt().setExpirationTime("5m").sign(key);
    const credentials = { client_id: clientID, client_secret: secret };
    const response = await fetch(issuer + "/auth/token", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ ...credentials, code, grant_type: "authorization_code" }),
    });
    if (!response.ok) return authError("apple_exchange_failed", response.status === 400 ? 400 : 503);
    const data = await response.json<{ id_token: string; refresh_token?: string; access_token?: string }>();
    const { payload } = await jwtVerify(data.id_token, appleKeys, {
      issuer, audience: clientID, algorithms: ["RS256"], maxTokenAge: "10m",
      requiredClaims: ["exp", "iat", "sub", "nonce"],
    });
    if (!payload.sub || payload.nonce !== await digest(verifier))
      return authError("invalid_apple_grant", 400);
    const email = (payload.email_verified === true || payload.email_verified === "true") &&
      typeof payload.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)
      ? emailKey(payload.email) : "";
    return { subject: payload.sub, email, credentials, token: data.refresh_token || data.access_token };
  } catch {
    return authError("apple_verification_failed", 503);
  }
}

export async function appleSignIn(req: Request, env: LegacyEnv, input: Input) {
  if (req.method !== "POST") return authError("Method not allowed", 405);
  if (new URL(req.url).searchParams.get("client_type") !== "mobile" ||
      req.headers.has("Origin") || req.headers.has("Cookie"))
    return authError("Native sign-in required", 403);
  const grant = await exchange(env, input);
  if (grant instanceof Response) return grant;
  const user = await resolveSocial(env, "apple", {
    subject: grant.subject, email: grant.email, name: "",
  });
  if (!user) return authError("apple_account_unavailable", 409);
  return issueSession(req, env, user);
}

// Obtain a fresh grant for deletion rather than persisting Apple tokens in D1.
export async function revokeAppleIfLinked(env: AuthEnv, id: string, input: Input) {
  const subject = await env.DB.prepare(
    "SELECT subject FROM tt_auth_providers WHERE user_id=? AND provider='apple'",
  ).bind(id).first<string>("subject");
  if (!subject) return null;
  if (!input.apple_code) return authError("apple_reauthentication_required", 403);
  const grant = await exchange(env, input);
  if (grant instanceof Response) return grant;
  if (grant.subject !== subject) return authError("apple_account_mismatch", 403);
  if (!grant.token) return authError("apple_revocation_failed", 503);
  const revoked = await fetch(issuer + "/auth/revoke", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ ...grant.credentials, token: grant.token }),
  }).catch(() => null);
  return revoked?.ok ? null : authError("apple_revocation_failed", 503);
}
