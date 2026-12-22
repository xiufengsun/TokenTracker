"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { test } = require("node:test");
const run = promisify(execFile);
const swiftAvailable = spawnSync("swiftc", ["--version"], { stdio: "ignore" }).status === 0;

test("macOS production summary single flight makes one HTTP request per date range", { skip: !swiftAvailable }, async (t) => {
  const viewModel = fs.readFileSync(path.join(__dirname, "../TokenTrackerBar/TokenTrackerBar/ViewModels/DashboardViewModel.swift"), "utf8");
  const helper = viewModel.match(/        var summaryRequests: \[String: Task<UsageSummaryFetchResult, Error>\] = \[:\][\s\S]*?\n        }/);
  assert.ok(helper, "execute the helper used by the production loadAll path");
  const fullLoad = viewModel.slice(viewModel.indexOf("func loadAll()"), viewModel.indexOf("private func finishDataLoad"));
  assert.ok(!/fetchSummary(?:WithSource)?\([^)]*from: rollingFrom,/.test(fullLoad), "rolling cards reuse today's summary instead of a separate summary fetch");
  const counts = new Map();
  const server = http.createServer((req, res) => {
    const params = new URL(req.url, "http://localhost").searchParams;
    const key = `${params.get("from")}|${params.get("to")}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    const value = params.get("from") === "2026-10-02" ? 100 : params.get("from") === "2026-10-01" ? 200 : 300;
    res.end(JSON.stringify({ value }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-summary-sharing-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const source = `
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
struct UsageSummaryFetchResult: Decodable { let value: Int }
@MainActor final class APIClient {
    static let shared = APIClient()
    func fetchSummaryWithSource(from: String, to: String) async throws -> UsageSummaryFetchResult {
        let url = URL(string: CommandLine.arguments[1] + "?from=" + from + "&to=" + to)!
        let (data, _) = try await URLSession.shared.data(from: url)
        return try JSONDecoder().decode(UsageSummaryFetchResult.self, from: data)
    }
}
@main struct Main {
    @MainActor static func main() async throws {
${helper[0]}
        let ranges = [("2026-10-02", "2026-10-02"), ("2026-10-02", "2026-10-02"), ("2026-10-01", "2026-10-02"), ("2023-10-03", "2026-10-02"), ("2023-10-03", "2026-10-02")]
        let values = try await withThrowingTaskGroup(of: Int.self) { group in
            for range in ranges {
                group.addTask { @MainActor in try await fetchSummary(from: range.0, to: range.1).value }
            }
            var values: [Int] = []
            for try await value in group { values.append(value) }
            return values.sorted()
        }
        print(values)
    }
}
`;
  const file = path.join(temp, "main.swift");
  const binary = path.join(temp, "summary-sharing");
  fs.writeFileSync(file, source);
  await run("swiftc", ["-parse-as-library", file, "-o", binary]);
  const { stdout } = await run(binary, [`http://127.0.0.1:${server.address().port}`]);
  assert.equal(stdout.trim(), "[100, 100, 200, 300, 300]");
  assert.equal(counts.size, 3);
  assert.deepEqual([...counts.values()], [1, 1, 1]);
});

test("macOS daily and today share an authenticated read and reject stale or local summaries", { skip: !swiftAvailable }, async (t) => {
  const root = path.join(__dirname, "../TokenTrackerBar/TokenTrackerBar");
  const client = fs.readFileSync(path.join(root, "Services/APIClient.swift"), "utf8");
  const view = fs.readFileSync(path.join(root, "ViewModels/DashboardViewModel.swift"), "utf8");
  const methods = client.match(/    func fetchDaily\([\s\S]*?func fetchTodayWithTrend\([\s\S]*?\n    }/);
  assert.ok(methods);
  assert.match(view, /fetchTodayWithTrend\(day: rollingTo, daily: dailyRequest\)/);
  assert.match(view, /let result = try await dailyRequest\.value/);
  const counts = { daily: 0, summary: 0 };
  const today = "2026-12-21";
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname.endsWith("/summary")) {
      counts.summary++;
      res.end(JSON.stringify({ from: today, to: today, totals: { total_tokens: 42 } }));
      return;
    }
    counts.daily++;
    assert.equal(url.searchParams.get("include_summary"), "last_day");
    const summary = {
      from: counts.daily === 3 ? "2026-11-21" : today, to: today,
      totals: { total_tokens: 77, total_cost_usd: "0.600000" },
      rolling: { last_7d: { to: today }, last_30d: { to: counts.daily === 4 ? "2026-12-20" : today } },
    };
    res.end(JSON.stringify({ from: "2026-11-21", to: today, data: [{ day: today, total_tokens: 77 }],
      ...(counts.daily === 2 ? {} : { summary }) }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-trend-sharing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = `
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
struct AccountViewSource { let isAccount: Bool }
struct AccountFetchResult<T> { let value: T; let source: AccountViewSource; let completedAt: Date }
struct UsageSummaryFetchResult { let summary: UsageSummaryResponse; let accountSource: AccountViewSource; let completedAt: Date }
actor APIClient {
    var latestAccountSummaryReadCompletedAt: Date?
    let isAccount: Bool
    init(_ isAccount: Bool) { self.isAccount = isAccount }
    func withAccountQueryItems(_ items: [URLQueryItem]) -> [URLQueryItem] { items }
    func fetchWithSource<T: Decodable>(_ path: String, queryItems: [URLQueryItem]) async throws -> AccountFetchResult<T> {
        var components = URLComponents(string: CommandLine.arguments[1] + path)!
        components.queryItems = queryItems
        let (data, _) = try await URLSession.shared.data(from: components.url!)
        return AccountFetchResult(value: try JSONDecoder().decode(T.self, from: data), source: .init(isAccount: isAccount), completedAt: Date())
    }
    func fetchSummaryWithSource(from: String, to: String) async throws -> UsageSummaryFetchResult {
        let old: AccountFetchResult<UsageSummaryResponse> = try await fetchWithSource("/summary", queryItems: [])
        return .init(summary: old.value, accountSource: old.source, completedAt: old.completedAt)
    }
${methods[0]}
}
@main struct Main {
    static func main() async throws {
        for index in 1...5 {
            let client = APIClient(index != 5)
            let daily = Task { try await client.fetchDaily(from: "2026-11-21", to: "2026-12-21") }
            let card = try await client.fetchTodayWithTrend(day: "2026-12-21", daily: daily)
            let chart = try await daily.value
            precondition(chart.value.data[0].totalTokens == 77)
            precondition(card.summary.totals.totalTokens == (index == 1 ? 77 : 42))
            if index == 1 {
                let at = await client.latestAccountSummaryReadCompletedAt
                precondition(card.completedAt == chart.completedAt && at == card.completedAt)
                precondition(card.summary.totals.totalCostUsd == "0.600000")
            }
        }
    }
}
`;
  const file = path.join(dir, "probe.swift");
  const binary = path.join(dir, "trend-sharing");
  fs.writeFileSync(file, source);
  await run("swiftc", ["-parse-as-library", file, ...["DailyUsage", "UsageSummary", "TokenTotals"]
    .map((name) => path.join(root, "Models", name + ".swift")), "-o", binary]);
  await run(binary, [`http://127.0.0.1:${server.address().port}`]);
  assert.deepEqual(counts, { daily: 5, summary: 4 });
});
