const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
  "Cache-Control": "no-store",
};

export type WrappedEntryEnv = {
  WRAPPED_ENTRY_ENABLED?: string;
  WRAPPED_ENTRY_YEAR?: string;
};

function enabled(value: string | undefined) {
  if (value == null || value.trim() === "") return true;
  return !["0", "false", "off"].includes(value.trim().toLowerCase());
}

function year(value: string | undefined, now = new Date()) {
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100) return parsed;
  return now.getUTCFullYear();
}

/** Public campaign switch. Clients hide the annual recap entry unless enabled is true. */
export function wrappedEntry(req: Request, env: WrappedEntryEnv, now = new Date()) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "GET")
    return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  return Response.json(
    { enabled: enabled(env.WRAPPED_ENTRY_ENABLED), year: year(env.WRAPPED_ENTRY_YEAR, now) },
    { headers },
  );
}
