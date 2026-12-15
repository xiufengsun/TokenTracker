import { describe, expect, it } from "vitest";
import { addLeaderboardPreloads, leaderboardModules, profileDocument } from "../../scripts/leaderboard-preload.mjs";
import { routes } from "../../vercel.json";

function chunk(fileName, options = {}) {
  return { type: "chunk", fileName, imports: [], isEntry: false, ...options };
}
const board = "assets/LeaderboardPage-build1.js";
const shared = "assets/table-utils-v2.js";
const vendor = "assets/react-hash.js";
const bundle = {
  [board]: chunk(board, {
    facadeModuleId: "C:\\project\\dashboard\\src\\pages\\LeaderboardPage.jsx",
    imports: [shared, vendor, "assets/site.js", "https://other.invalid/script.js", "assets/logo.svg"],
    dynamicImports: ["assets/optional.js"],
  }),
  [shared]: chunk(shared, { imports: [vendor, board] }),
  [vendor]: chunk(vendor),
  "assets/site.js": chunk("assets/site.js", { isEntry: true }),
  "assets/logo.svg": { type: "asset", fileName: "assets/logo.svg" },
  "assets/optional.js": chunk("assets/optional.js"),
  "https://other.invalid/script.js": chunk("https://other.invalid/script.js"),
};
describe("public leaderboard module hints", () => {
  it("follows only the local static chunk graph, including a shared dependency once", () => {
    expect(leaderboardModules(bundle, "/")).toEqual([board, shared, vendor]);
  });
  it("keeps custom bases, merged routes and missing pages untouched", () => {
    expect(leaderboardModules(bundle, "/custom/")).toEqual([]);
    expect(leaderboardModules({}, "/")).toEqual([]);
    const merged = { ...bundle, [board]: { ...bundle[board], isEntry: true } };
    expect(leaderboardModules(merged, "/")).toEqual([]);
  });
  it("starts only the profile's static imports on a shared page", () => {
    const profile = "assets/LeaderboardProfilePage-build2.js";
    const graph = { ...bundle, [profile]: chunk(profile, {
      facadeModuleId: "/dashboard/src/pages/LeaderboardProfilePage.jsx",
      imports: [vendor],
      dynamicImports: [board],
    }) };
    expect(leaderboardModules(graph, "/", "LeaderboardProfilePage")).toEqual([profile, vendor]);
    expect(leaderboardModules(graph, "/")).toEqual([board, shared, vendor]);
    expect(leaderboardModules(bundle, "/", "LeaderboardProfilePage")).toEqual([]);
  });
  it("keeps landing badges in the no-script fallback and preserves the app root", () => {
    const fallback = '<main class="aeo-seed-content" aria-label="summary"><img src="badge.png"></main>';
    const root = '<div id="root"></div>';
    const doc = profileDocument("<head></head><body>" + fallback + root + "</body>", [vendor]);
    expect(doc).toContain("<noscript>" + fallback + "</noscript>" + root);
    expect(doc).toContain('rel="modulepreload" crossorigin href="/' + vendor + '"');
    expect(profileDocument("<head></head>" + root, [])).toBe("<head></head>" + root);
  });
  it("routes only shared IDs to the static document, before the SPA fallback", () => {
    const route = routes.find(item => item.dest === "/profile.html");
    expect(routes.indexOf(route)).toBeLessThan(routes.findIndex(item => item.dest === "/index.html"));
    const match = new RegExp(route.src);
    for (const path of ["/u/token_User-12", "/u/01234567-89ab-4cde-abcd-0123456789ab/"])
      expect(match.test(path)).toBe(true);
    for (const path of ["/", "/u/", "/u/a/b", "/u/a.js", "/assets/u/a", "/leaderboard", "/share/abc", "/auth/callback"])
      expect(match.test(path)).toBe(false);
  });
  it("preserves the title, entry script and existing preloads", () => {
    const page = '<head><title>Board</title><link rel="modulepreload" href="/' + vendor + '">' +
      '<script type="module" src="/assets/site.js"></script></head>';
    const files = [...leaderboardModules(bundle, "/"), "assets/site.js"];
    const html = addLeaderboardPreloads(page, files);
    expect(html).toContain('<link rel="modulepreload" crossorigin href="/' + board + '">');
    expect(html).toContain('<script type="module" src="/assets/site.js"></script>');
    expect(html).toContain("<title>Board</title>");
    expect(html.match(/rel="modulepreload"/g)).toHaveLength(3);
    expect(addLeaderboardPreloads(html, files)).toBe(html);
    expect(addLeaderboardPreloads(page, [])).toBe(page);
  });
});
