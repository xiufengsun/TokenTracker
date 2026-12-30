import { scheduledReports } from "./report-jobs";
import { dispatchAuth } from "./auth-router";
import { dispatchDevice } from "./devices";
import { dispatchBilling } from "./billing";
import { dispatchReports } from "./reports";
import { dispatchResetRadar } from "./reset-radar";
import { dispatchUsageMirror, mirrorUsage } from "./usage-mirror";
let previous: { payload: string; etag: string } | undefined;
async function communitySnapshotResponse(
  request: Request,
  payload: string,
  headers: Record<string, string>,
) {
  if (previous?.payload !== payload) {
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(payload),
    );
    previous = {
      payload,
      etag: `W/"tt-community-${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")}"`,
    };
  }
  const etag = previous.etag;
  const conditional = request.headers.get("If-None-Match")?.trim();
  const matches =
    conditional === "*" ||
    conditional
      ?.split(",")
      .some((value) => value.trim().replace(/^W\//, "") === etag.slice(2));
  return new Response(matches ? null : payload, {
    status: matches ? 304 : 200,
    headers: {
      ...headers,
      ETag: etag,
      Vary: "Accept-Encoding",
      "Access-Control-Expose-Headers": "ETag",
    },
  });
}
async function communityPayload(
  request: Request,
  db: D1Database,
  ctx: ExecutionContext,
) {
  const url = new URL(request.url);
  const bypass =
    request.method !== "GET" ||
    !!url.search ||
    [
      "Authorization",
      "Cookie",
      "If-None-Match",
      "If-Modified-Since",
      "Range",
    ].some((h) => request.headers.has(h)) ||
    /no-cache|no-store|max-age=0/i.test(
      request.headers.get("Cache-Control") ?? "",
    ) ||
    request.cache === "no-store" ||
    request.cache === "no-cache";
  const cache = bypass || typeof caches === "undefined" ? null : caches.default;
  const key = new Request(new URL("/.tt-cache/community-v1", url));
  if (cache) {
    try {
      const response = await cache.match(key);
      if (
        response?.status === 200 &&
        response.headers.get("X-TT-Fragment") === "community-v1"
      ) {
        return { payload: await response.text(), state: "hit" };
      }
    } catch {}
  }
  const payload = await db
    .prepare("SELECT payload FROM community_snapshot WHERE id = 'total'")
    .first<string>("payload");
  if (cache && payload) {
    ctx.waitUntil(
      cache
        .put(
          key,
          new Response(payload, {
            headers: {
              "Cache-Control": "public, max-age=30",
              "Content-Type": "application/json",
              "X-TT-Fragment": "community-v1",
            },
          }),
        )
        .catch(() => void 0),
    );
  }
  return { payload, state: cache ? "miss" : "bypass" };
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, apikey, If-None-Match",
};

const api: ExportedHandler<Env> = {
  async scheduled(event, env) {
    if (event.cron === "* * * * *") {
      if (!env.USAGE_MIRROR_SOURCE_URL) return;
      // A client flush handles one batch for responsiveness; the cron can drain
      // more of the backlog while keeping the invocation bounded.
      for (let batch = 0; batch < 20; batch++) {
        if (!(await mirrorUsage(env, null))) break;
      }
      return;
    }
    await scheduledReports(event.cron, env);
  },
  async fetch(request, env, ctx): Promise<Response> {
    try {
      const routed =
        (await dispatchUsageMirror(request, env)) ??
        (await dispatchAuth(request, env)) ??
        (await dispatchDevice(request, env)) ??
        (await dispatchBilling(request, env)) ??
        (await dispatchReports(request, env, ctx)) ??
        (await dispatchResetRadar(request, env, ctx));
      if (routed) return routed;
    } catch {
      return Response.json(
        { error: "internal error" },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      );
    }
    const path = new URL(request.url).pathname;
    if (
      path !== "/functions/tokentracker-community-models" &&
      path !== "/tokentracker-community-models"
    ) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") {
      return Response.json(
        { error: "Method not allowed" },
        { status: 405, headers: cors },
      );
    }
    try {
      const { payload, state } = await communityPayload(request, env.DB, ctx);
      if (payload === null) {
        return Response.json(
          { error: "community stats snapshot is not ready" },
          {
            status: 503,
            headers: {
              ...cors,
              "Cache-Control": "no-store",
              "Retry-After": "30",
            },
          },
        );
      }
      return await communitySnapshotResponse(request, payload, {
        ...cors,
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300, stale-while-revalidate=86400",
        "X-Community-Stats-Source": "snapshot",
        "Server-Timing": 'community;desc="' + state + '"',
      });
    } catch {
      return Response.json(
        { error: "internal error" },
        { status: 500, headers: cors },
      );
    }
  },
};

export default api;
