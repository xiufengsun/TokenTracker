const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
  "Cache-Control": "no-store",
};

// The live release inherits bindings and rejects new or changed ones.
// Flip this flag and ship a code-only Worker release to take the entry down.
export const wrappedCampaign = { enabled: true, year: 2026 };

/** Public campaign switch. Clients hide the annual recap entry unless enabled is true. */
export function wrappedEntry(req: Request, campaign = wrappedCampaign) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "GET")
    return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  return Response.json(
    { enabled: campaign.enabled, year: campaign.year },
    { headers },
  );
}
