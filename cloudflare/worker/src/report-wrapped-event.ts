import taxonomy from "../../../src/lib/wrapped-events.json";
import { jsonInput } from "./auth";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

export async function wrappedEvent(req: Request, db: D1Database) {
  const reply = (status: number) => new Response(null, { status, headers });
  if (req.method === "OPTIONS") return reply(204);
  if (req.method !== "POST") return reply(405);
  if (req.headers.has("Authorization") || new URL(req.url).search) return reply(400);
  const body = await jsonInput(req, 128);
  if (!body || Object.keys(body).length !== 3) return reply(400);
  const { action, source, shell } = body;
  if (typeof action !== "string" || !taxonomy.actions.includes(action) ||
      typeof source !== "string" || !taxonomy.sources.includes(source) ||
      typeof shell !== "string" || !taxonomy.shells.includes(shell)) return reply(400);
  await db.prepare(
    "INSERT INTO tt_wrapped_events(day,source,shell,action) VALUES(date('now'),?,?,?) " +
    "ON CONFLICT(day,source,shell,action) DO UPDATE SET hits=hits+1",
  ).bind(source, shell, action).run();
  return reply(204);
}
