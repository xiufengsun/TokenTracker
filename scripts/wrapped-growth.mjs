// Operator report. Reads aggregate counters and the public repository total only.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const worker = fileURLToPath(new URL("../cloudflare/worker/", import.meta.url));
const cli = join(worker, "node_modules", ".bin", process.platform === "win32" ? "cf.cmd" : "cf");
const cf = (...args) => JSON.parse(execFileSync(cli, args, {
  cwd: worker, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
}));
const repo = "xiufengsun/TokenTracker";
const baseline = { stars: 2381, measuredAt: "2026-12-18T16:13:58.449Z", release: "1.5.60" };
const { deployments } = cf("workers", "deployments", "list", "--worker", "tokentracker-api", "--per-page", "1");
const version = deployments[0].versions.find(v => v.percentage === 100);
if (!version) throw new Error("Production traffic is split. Check the active database before reporting.");
const { bindings } = cf("workers", "versions", "get", version.version_id, "--worker", "tokentracker-api");
const db = bindings.find(b => b.name === "DB" && b.type === "d1");
if (!db?.id) throw new Error("Missing production DB binding");
const daily = process.argv.includes("--daily");
const sql = `SELECT ${daily ? "day," : ""} source, action, sum(hits) AS n
  FROM tt_wrapped_events GROUP BY ${daily ? "day," : ""} source, action ORDER BY 1,2`;
const [{ results }] = cf("d1", "query", db.id, "--sql", sql);
const response = await fetch(`https://api.github.com/repos/${repo}`, {
  headers: { "User-Agent": "TokenTracker-annual-report" }, signal: AbortSignal.timeout(15000),
});
if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
const { stargazers_count: stars } = await response.json();
if (!Number.isSafeInteger(stars)) throw new Error("Missing star count");
const report = { measuredAt: new Date().toISOString(), baseline, stars, netStars: stars - baseline.stars, results };
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`年鉴活动 · ${report.measuredAt} · UTC`);
  const rows = {};
  for (const day of daily ? [...new Set(results.map(row => row.day))] : ["累计"]) {
    for (const [channel, label] of [["share","分享页"],["homepage","官网横幅"],["dashboard","客户端"],["direct","直接访问"],["achievements","成就"]]) {
      const counts = Object.fromEntries(results.filter(r => (!daily || r.day === day) && r.source === channel).map(r => [r.action,r.n]));
      rows[day+" "+label] = { 浏览分享: counts.visitor || 0, 点击生成: counts.create_click || 0,
        点击下载入口: counts.download_click || 0, 新注册估算: counts.signup || 0, 打开个人年鉴: counts.ready || 0,
        创建链接: counts.share_create || 0, 复制链接: counts.share_copy || 0, GitHub点击: counts.github_click || 0 };
    }
  }
  console.table(rows);
  console.log(`仓库 Star ${stars}，对比发布前 ${baseline.stars} 净增 ${report.netStars}。全仓库变化，不归因给活动。`);
}
