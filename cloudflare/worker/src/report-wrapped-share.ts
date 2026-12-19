import { parseWrappedSnapshot } from "../../../src/lib/wrapped-share-schema.mjs";
import { getAccountId, jsonInput, type AuthEnv } from "./auth";

const shareCors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
  "Cache-Control": "private, no-store",
};
const shareJson = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: shareCors });
const maxBytes = 160 * 1024;
const invalid = () => shareJson({ error: "Invalid share request" }, 400);
const missing = () => shareJson({ error: "Share not found" }, 404);
const validYear = (year: unknown): year is number =>
  typeof year === "number" && Number.isInteger(year) && year >= 2000 && year <= 2100;

function newShareId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function wrappedShare(req: Request, env: AuthEnv) {
  const params = new URL(req.url).searchParams;
  const db = env.DB;
  if (req.method !== "GET" && req.method !== "POST")
    return shareJson({ error: "Method not allowed" }, 405);

  // Anonymous reads only consult saved snapshots, never the owner's live reports.
  if (req.method === "GET" && params.has("id")) {
    const id = params.get("id")!;
    if (params.size !== 1 || !/^[a-f0-9]{32}$/.test(id)) return missing();
    const raw = await db
      .prepare("SELECT snapshot FROM tt_wrapped_shares WHERE share_id=?")
      .bind(id)
      .first<string>("snapshot");
    if (!raw) return missing();
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return missing(); }
    const snapshot = parseWrappedSnapshot(parsed);
    return snapshot ? shareJson({ snapshot }) : missing();
  }

  const owner = await getAccountId(req, env);
  if (!owner) return shareJson({ error: "Unauthorized" }, 401);
  if (req.method === "GET") {
    const year = Number(params.get("year"));
    if (params.size !== 1 || !validYear(year) || String(year) !== params.get("year")) return invalid();
    const id = await db
      .prepare("SELECT share_id FROM tt_wrapped_shares WHERE user_id=? AND year=?")
      .bind(owner, year)
      .first<string>("share_id");
    return shareJson({ id });
  }

  if (params.size || !/^application\/json(?:;|$)/i.test(req.headers.get("Content-Type") || ""))
    return invalid();
  const body = await jsonInput(req, maxBytes);
  if (body === undefined) return shareJson({ error: "Share too large" }, 413);
  if (!body || Object.keys(body).length !== 2) return invalid();
  if (body.action === "revoke" && validYear(body.year)) {
    await db
      .prepare("DELETE FROM tt_wrapped_shares WHERE user_id=? AND year=?")
      .bind(owner, body.year)
      .run();
    return shareJson({ ok: true });
  }
  if (body.action !== "publish") return invalid();
  const snapshot = parseWrappedSnapshot(body.snapshot);
  if (!snapshot) return invalid();

  // Re-publishing updates the existing URL atomically. Revocation removes
  // the whole record so a later publish never reactivates a withdrawn URL.
  const id = await db
    .prepare(
      `INSERT INTO tt_wrapped_shares(user_id,year,share_id,snapshot) VALUES(?,?,?,?)
       ON CONFLICT(user_id,year) DO UPDATE SET snapshot=excluded.snapshot
       RETURNING share_id`,
    )
    .bind(owner, snapshot.year, newShareId(), JSON.stringify(snapshot))
    .first<string>("share_id");
  return id ? shareJson({ id }) : shareJson({ error: "Share not created" }, 409);
}
