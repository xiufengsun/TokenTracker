import { createRemoteJWKSet, jwtVerify } from "jose";

// Only for the read-only maintenance probe. Never use this identity for
// publishing, queue mutations, login, or any other administrative operation.
const issuer = "https://token.actions.githubusercontent.com";
const audience = "https://api.tokentracker.cc/maintenance";
const repository = "xiufengsun/TokenTracker";
const environment = "cloudflare-monitor";
const repositoryId = "1201960789";
const ownerId = "10932671";
const workflow = repository + "/.github/workflows/leaderboard-freshness.yml@refs/heads/main";
const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks"), {
  timeoutDuration: 5000,
  cooldownDuration: 30_000,
  cacheMaxAge: 600_000,
});

export async function maintenanceIdentity(req: Request) {
  if (req.method !== "GET") return false;
  const token = req.headers.get("x-tt-maintenance-identity");
  if (!token || token.length > 16_384) return false;
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer, audience, algorithms: ["RS256"],
      maxTokenAge: 360, clockTolerance: 5,
      requiredClaims: ["exp", "iat", "sub"],
    });
    // GitHub supports both subject formats. Pin the immutable IDs in
    // separate signed claims even when the subject uses older names.
    const subject = payload.sub;
    return (subject === `repo:${repository}:environment:${environment}` ||
      subject === `repo:xiufengsun@${ownerId}/TokenTracker@${repositoryId}:environment:${environment}`) &&
      payload.aud === audience &&
      payload.repository === repository &&
      payload.repository_id === repositoryId &&
      payload.repository_owner_id === ownerId &&
      payload.workflow_ref === workflow &&
      payload.environment === environment &&
      payload.ref === "refs/heads/main" && payload.ref_type === "branch" &&
      payload.runner_environment === "github-hosted" &&
      (payload.event_name === "schedule" || payload.event_name === "workflow_dispatch");
  } catch {
    return false;
  }
}
