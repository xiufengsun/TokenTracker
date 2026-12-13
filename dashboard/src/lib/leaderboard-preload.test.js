import { describe, expect, it } from "vitest";
import { addLeaderboardPreloads, leaderboardModules } from "../../scripts/leaderboard-preload.mjs";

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
