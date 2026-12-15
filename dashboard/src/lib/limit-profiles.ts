import { getLocalApiAuthHeaders } from "./local-api-auth";
import { isLocalDashboardHost } from "./host-mode";

export async function limitProfiles(input?: Record<string, unknown>) {
  if (!isLocalDashboardHost()) throw new Error("Local accounts require the local dashboard");
  const res = await fetch("/functions/tokentracker-limit-profiles", {
    method: input ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(await getLocalApiAuthHeaders()) },
    ...(input ? { body: JSON.stringify(input) } : {}),
    cache: "no-store",
  });
  const result = await res.json();
  if (!res.ok) throw Object.assign(new Error("Local limit profiles unavailable"), { code: result.code });
  return result;
}
