import { getInsforgeRemoteUrl } from "./insforge-config";
import { dataBaseUrlFor } from "./function-url";
import { CLOUDFLARE_API_URL } from "./insforge-deployment-config.mjs";
import { manageWrappedShare } from "./api";
import { createWrappedSnapshot } from "./wrapped-snapshot";

export function supportsWrappedLinks() {
  // A private deployment must never publish data to the hosted service.
  return dataBaseUrlFor(getInsforgeRemoteUrl()) === CLOUDFLARE_API_URL;
}

function urlFor(id) {
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw new Error("invalid_share_id");
  return "https://www.tokentracker.cc/wrapped/share#" + id;
}

// Give the frame only the three operations for this report. No session data
// or API client is embedded in the film or in downloaded copies.
export function createWrappedLinks(auth, summary, getLanguage) {
  const { year } = summary;
  return {
    async status() {
      const { id } = await manageWrappedShare(auth, year);
      return id === null ? null : urlFor(id);
    },
    async publish() {
      const snapshot = createWrappedSnapshot(summary, getLanguage());
      const { id } = await manageWrappedShare(auth, year, { action: "publish", snapshot });
      return urlFor(id);
    },
    async revoke() {
      const result = await manageWrappedShare(auth, year, { action: "revoke", year });
      if (result.ok !== true) throw new Error("revoke_failed");
    },
  };
}
