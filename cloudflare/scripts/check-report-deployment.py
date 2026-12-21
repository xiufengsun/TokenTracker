"""Verify the built Worker; only --deploy can upload or switch production traffic."""
import argparse
import base64
from collections import Counter
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import time
import uuid
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
WORKER = "tokentracker-api"
SCRIPT = "/workers/scripts/" + WORKER
OUTPUT = ROOT / "worker/.cloudflare/output/v1/workers/default"
DAILY_RUNS = {"7,37 * * * *": 48, "17,47 * * * *": 48, "23 */6 * * *": 4, "32 */6 * * *": 4,
              "17 * * * *": 24, "41 * * * *": 24, "*/2 * * * *": 720, "12 4 * * *": 1}
TIMERS = set(DAILY_RUNS)
# The last reviewed production build before Git provenance was introduced.
BASELINE = "3abb7aa5f91e18fe47cd981e467e8f92bb1a36da5e4b0d3ad5b03af7ad88b1a1"
# The verified v81 module serving 03d21ad3 before migrations 0085/0086.
PRE_HOURLY_STORAGE = "9654fd649c72a16065710206ccf261262e4a376b83bbbd43680fcb96158120f9"
FEATURES = {
    "incremental rollups": ["report_day_stage", "report_changed_accounts", "report_total_parts", "total-build"],
    "aggregates": ["community_aggregate_cache", "community_platform_counts", "community_refresh_guard"],
    "rankings": ["consent-v1:", "report_board_totals", "report_profile_generation", "badges-completed"],
    "hourly storage": ["hourly_points", "hourly_usage", "hourly_restore", "hourly_series", "hourly_slots"],
    "account reads": ["hourly_devices", "month_conversations", "report_failure", "first-primary"],
    "device sync": ["history_window_rows", "device_reset_scope_build", "usage_separate_from", "reset_banks_json"],
    "auth": ["tt_account_deletion_requests", "Session storage temporarily unavailable", "csrf_digest"],
    "recap": ["tt_wrapped_shares", "tt_wrapped_events", "wrapped-share"],
    "pricing": ["step-5-preview", "glm-5.4", "mimo-v2.6", "gpt-6.3-astra"],
}


def require(ok, detail):
    if not ok:
        raise SystemExit(detail)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def main_head():
    sha = git("rev-parse", "HEAD")
    remote = git("ls-remote", "--exit-code", "origin", "refs/heads/main").split()[0]
    require(sha == remote, "Release checkout must match origin/main.")
    require(not git("status", "--porcelain", "--untracked-files=normal"), "Release checkout has local changes.")
    return sha


def check_bundle(code, *, running_db=None):
    missing = [feature for feature, markers in FEATURES.items() if any(m not in code for m in markers)]
    # This exception is only for the already running, byte-identical predecessor.
    # Every candidate, including the first deployment, must support both formats.
    if running_db and missing == ["hourly storage"] and hashlib.sha256(code.encode()).hexdigest() == PRE_HOURLY_STORAGE:
        slots = request("/d1/database/" + running_db + "/query", {"sql": "SELECT 1 FROM hourly_slots LIMIT 1"})
        require(not slots[0]["results"], "The running Worker cannot read existing packed usage.")
        missing = []
    require(not missing, "Missing Worker behavior: " + ", ".join(missing))
    require(all(timer in code for timer in TIMERS), "Worker handler missing a production timer.")


def check_config(config):
    require(config["name"] == WORKER and config["domains"] == ["api.tokentracker.cc"], "Wrong target.")
    require(not config.get("placement"), "Manage production placement through release:live --placement.")
    timers = [t["schedule"] for t in config["triggers"] if t["type"] == "scheduled"]
    if config["env"]["USAGE_MIRROR_SOURCE_URL"]["value"]:
        timers.remove("* * * * *")
    require(sorted(timers) == sorted(TIMERS), "Production report trigger drift.")
    require(config["env"]["TOKENTRACKER_BILLING_ENVIRONMENT"]["value"] == "live", "Wrong billing mode.")


def request(path, data=None, content_type="application/json"):
    url = "https://api.cloudflare.com/client/v4"
    if path != "/graphql":
        url += "/accounts/" + os.environ["CLOUDFLARE_ACCOUNT_ID"]
    headers = {"Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"], "Content-Type": content_type}
    body = json.dumps(data).encode() if isinstance(data, dict) else data
    with urlopen(Request(url + path, data=body, headers=headers), timeout=60) as response:
        result = json.load(response)
    if path == "/graphql":
        require(not result.get("errors") and result.get("data"), "Cloudflare analytics unavailable.")
        return result["data"]
    require(result["success"], "Cloudflare request failed for " + path)
    return result["result"]


def check_health(now):
    # Use the analytics plane only. Even a COUNT on an unfiltered index can
    # occupy the production D1 primary long enough to block authentication.
    end = (now - timedelta(minutes=5)).replace(minute=0, second=0, microsecond=0)
    start = end - timedelta(hours=24)
    data = request("/graphql", {
        "query": """query($account: string!, $database: string!, $worker: string!, $from: Time!, $to: Time!) {
          viewer { accounts(filter:{accountTag:$account}) {
            usage: d1AnalyticsAdaptiveGroups(limit:30,filter:{databaseId:$database,datetime_geq:$from,datetime_lt:$to}) {
              dimensions {datetimeHour} sum {rowsRead rowsWritten}
            }
            storage: d1StorageAdaptiveGroups(limit:30,filter:{databaseId:$database,datetime_geq:$from,datetime_lt:$to}) {
              dimensions {datetimeHour} max {databaseSizeBytes}
            }
            jobs: workersInvocationsScheduled(limit:1000,filter:{scriptName:$worker,datetime_geq:$from,datetime_lt:$to}) {
              datetime cron status
            }
          } }
        }""",
        "variables": {"account": os.environ["CLOUDFLARE_ACCOUNT_ID"],
                      "database": os.environ["TT_PRODUCTION_D1_ID"], "worker": WORKER,
                      "from": start.strftime("%Y-%m-%dT%H:%M:%SZ"), "to": end.strftime("%Y-%m-%dT%H:%M:%SZ")},
    })
    accounts = data["viewer"]["accounts"]
    require(len(accounts) == 1, "Missing production analytics account.")
    account = accounts[0]
    usage, storage, jobs = account["usage"], account["storage"], account["jobs"]
    hours = {(start + timedelta(hours=i)).strftime("%Y-%m-%dT%H:00:00Z") for i in range(24)}
    for kind, rows in (("usage", usage), ("storage", storage)):
        require(len(rows) == 24 and {r["dimensions"]["datetimeHour"] for r in rows} == hours,
                f"Incomplete D1 {kind} data for the last 24 complete hours.")
    require(0 < len(jobs) < 1000, "Missing or truncated scheduled invocation history.")
    reads = sum(r["sum"]["rowsRead"] for r in usage)
    writes = sum(r["sum"]["rowsWritten"] for r in usage)
    size = max(storage, key=lambda r: r["dimensions"]["datetimeHour"])["max"]["databaseSizeBytes"]
    print(f"{start.isoformat()} to {end.isoformat()} (exclusive). D1 estimates: {reads:,} reads, "
          f"{writes:,} writes, {size:,} allocated bytes. Allocation can include reusable pages.")
    seen = Counter(j["cron"] for j in jobs)
    failures = Counter(j["cron"] for j in jobs if j["status"] != "success")
    for cron in sorted(TIMERS | seen.keys()):
        print(f"{cron}: {seen[cron] - failures[cron]}/{seen[cron]} successful")
    problems = []
    if any(seen[timer] != n for timer, n in DAILY_RUNS.items()) or failures:
        problems.append("missing or unsuccessful scheduled invocations")
    if writes * 31 > 50_000_000:
        problems.append("write pace exceeds the 50M allowance for a 31-day month")
    if size >= 9_000_000_000:
        problems.append("review allocated storage against the 10 GB database limit")
    require(not problems, "Review: " + ", ".join(problems))


def check_head(expected):
    versions = request(SCRIPT + "/deployments")["deployments"][0]["versions"]
    require(versions == [{"version_id": expected, "percentage": 100}],
            "Production changed or traffic is split. Review the current version before deploying.")


def version(vid):
    data = request("/workers/workers/" + WORKER + "/versions/" + str(uuid.UUID(vid)) + "?include=modules")
    files = {m["name"]: m for m in data.pop("modules")}
    require(list(files) == ["index.js"], "Unexpected Worker modules. Review the complete deployment.")
    return data, base64.b64decode(files["index.js"]["content_base64"])


def check_schema(db):
    # Build an independent catalog, so a successful migration record cannot
    # conceal a missing column, index or invalidation trigger.
    sql = "SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'"
    def normalize(statement):
        return re.sub(r'\s+|["`]', '', re.sub(r'--[^\n]*', '', statement))

    with sqlite3.connect(":memory:") as local:
        for path in sorted((ROOT / "migrations").glob("*.sql")):
            local.executescript(path.read_text())
        expected = {key: normalize(ddl) for key, ddl in local.execute(sql)}
    rows = request("/d1/database/" + db + "/query", {"sql": sql})[0]["results"]
    actual = {r["name"]: normalize(r["sql"]) for r in rows}
    retired = sorted({"snapshot_user", "tokentracker_hourly_deepseek_hour"} & actual.keys())
    require(not retired, "D1 still maintains retired indexes: " + str(retired))
    missing = sorted(expected.keys() - actual.keys())
    require(not missing, "Missing D1 objects: " + str(missing))
    changed = sorted(k for k in expected if actual[k] != expected[k])
    require(not changed, "D1 definition drift: " + str(changed))
    print(f"Verified {len(expected)} D1 definitions.")


def check_schedules(bindings):
    timers = [s["cron"] for s in request(SCRIPT + "/schedules")["schedules"]]
    expected = set(TIMERS)
    if bindings["USAGE_MIRROR_SOURCE_URL"].get("text"):
        expected.add("* * * * *")
    require(sorted(timers) == sorted(expected), "Live schedules differ from the release contract.")
    return len(timers)


def check_live(expected, code, config=None):
    check_head(expected)
    live, previous = version(expected)
    digest = hashlib.sha256(previous).hexdigest()
    if digest != BASELINE:
        tag = live["annotations"].get("workers/message", "")
        match = re.fullmatch(r"git:([0-9a-f]{40}) sha256:([0-9a-f]{64})", tag)
        require(match and match[2] == digest, "Untracked production change. Reconcile it with Git before release.")
        git("merge-base", "--is-ancestor", match[1], "HEAD")
    bindings = {b["name"]: b for b in live["bindings"]}
    db = bindings["DB"]["id"]
    require(db == os.environ["TT_PRODUCTION_D1_ID"], "D1 binding mismatch.")
    if digest != BASELINE:
        check_bundle(previous.decode(), running_db=db)
    timer_count = check_schedules(bindings)
    if config:
        check_config(config)
        require(config["env"]["DB"]["id"] == db, "Candidate uses a different D1 database.")
        for name, item in config["env"].items():
            require(name in bindings, "Unprovisioned binding: " + name)
            if item["type"] == "text":
                require(bindings[name].get("text") == item["value"], "Live binding drift: " + name)
        require(all(name in config["env"] for name,b in bindings.items() if b["type"] != "secret_text"),
                "Candidate omitted an active binding.")
        require(config["compatibilityDate"] == live["compatibility_date"] and
                config["compatibilityFlags"] == live["compatibility_flags"], "Compatibility settings differ.")
    check_schema(db)
    print(f"Verified Worker v{live['number']}, {timer_count} timers, candidate SHA256 {hashlib.sha256(code).hexdigest()}")
    return live


def check_board(period, data, now):
    require(isinstance(data.get("entries"), list) and data["entries"] and isinstance(data.get("tools"), list),
            f"{period} board is unavailable or empty.")
    try:
        stamp = datetime.fromisoformat(str(data.get("generated_at")).replace("Z", "+00:00"))
        age = (now - stamp).total_seconds() / 60
    except (TypeError, ValueError):
        raise SystemExit(f"{period} board has an invalid timestamp.") from None
    # Keep this bound aligned with the public leaderboard freshness check.
    require(-1 <= age <= (420 if period == "total" else 60),
            f"{period} board timestamp is outside the freshness window ({age:.1f} minutes).")


def probe(sha, previous_sha):
    for period in ("week", "month", "total"):
        url = ("https://api.tokentracker.cc/functions/tokentracker-leaderboard"
               f"?period={period}&limit=100&offset=0&tools=1")
        # A verified deployment can briefly serve its prior commit at an edge.
        # Never retry an absent or unrelated build marker, or redeploy on lag.
        for delay in (0, 2, 5, 10, 15):
            if delay:
                time.sleep(delay)
            raw = subprocess.check_output(["curl", "--silent", "--show-error", "--fail",
                                           "--max-time", "20", "--retry", "2", "--write-out",
                                           "\n%header{X-TT-Worker-Commit}", url])
            body, revision = raw.rsplit(b"\n", 1)
            served = revision.decode()
            if served == sha or served != previous_sha:
                break
        require(served == sha, "Public route did not serve the verified Git commit.")
        data = json.loads(body)
        check_board(period, data, datetime.now(timezone.utc))
        print(period, data["generated_at"], data["total_entries"])


def placement_mode(version_info):
    placement = version_info.get("placement")
    if placement is None or placement == {}:
        return "off"
    require(placement == {"mode": "smart"}, "Unexpected Worker placement. Review the active configuration.")
    return "smart"


def deploy(sha, live, code, placement=None):
    # Inherit secrets and operational settings. Never update triggers or bindings
    # as a side effect of a code-only release.
    tag = f"git:{sha} sha256:{hashlib.sha256(code).hexdigest()}"
    current = placement_mode(live)
    if placement is not None:
        require(live.get("annotations", {}).get("workers/message") == tag,
                "A placement change requires the same build already serving all traffic.")
        require(placement in ("smart", "off") and current != placement,
                "Expected a change between smart and off placement.")
    target = placement or current
    meta = {k: live[k] for k in ("main_module", "compatibility_date", "compatibility_flags")}
    # Version uploads use an omitted placement field to turn routing back off.
    if target == "smart":
        meta["placement"] = {"mode": "smart"}
    meta["bindings"] = [{"name": b["name"], "type": "inherit"} for b in live["bindings"]]
    meta["annotations"] = {"workers/message": tag}
    boundary = uuid.uuid4().hex
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n'
            f'{json.dumps(meta)}\r\n--{boundary}\r\nContent-Disposition: form-data; name="index.js"; filename="index.js"\r\n'
            'Content-Type: application/javascript+module\r\n\r\n').encode() + code + f'\r\n--{boundary}--\r\n'.encode()
    check_head(live["id"])
    vid = request(SCRIPT + "/versions", body, "multipart/form-data; boundary=" + boundary)["id"]
    print("Uploaded inactive candidate", vid, flush=True)
    uploaded, actual = version(vid)
    require(actual == code and uploaded["annotations"].get("workers/message") == tag, "Uploaded code or provenance mismatch.")
    require(placement_mode(uploaded) == target, "Uploaded placement differs from the reviewed target.")
    for key in ("main_module", "bindings", "compatibility_date", "compatibility_flags"):
        require(uploaded[key] == live[key], "Uploaded settings changed: " + key)
    # Neither a cron edit nor a D1 schema change necessarily creates a Worker version.
    bindings = {item["name"]: item for item in live["bindings"]}
    check_schedules(bindings)
    check_schema(bindings["DB"]["id"])
    require(main_head() == sha, "Git moved during verification.")
    check_head(live["id"])
    request(SCRIPT + "/deployments", {"strategy": "percentage", "versions": [{"version_id": vid, "percentage": 100}],
                                      "annotations": {"workers/message": tag}})
    check_head(vid)
    print("Confirmed 100% traffic on", vid, "placement", target, flush=True)
    old = re.fullmatch(r"git:([a-f0-9]{40}) sha256:[a-f0-9]{64}", live.get("annotations", {}).get("workers/message", ""))
    probe(sha, old[1] if old else None)
    check_head(vid)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path, nargs="?")
    parser.add_argument("--expected-version")
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--deploy", action="store_true")
    parser.add_argument("--placement", choices=("smart", "off"),
                        help="Change placement only. A normal code release preserves the live mode.")
    parser.add_argument("--health", action="store_true", help="Read D1 metrics and scheduled outcomes without querying D1.")
    args = parser.parse_args()
    require(not args.placement or args.deploy, "--placement requires an explicit release.")
    if args.health:
        require(not (args.offline or args.deploy or args.candidate or args.expected_version),
                "--health is a standalone read-only check.")
        return check_health(datetime.now(timezone.utc))
    require(args.offline or args.expected_version, "Supply --expected-version for a live check.")
    if args.deploy:
        require(not args.offline and not args.candidate, "Only the verified main build may be deployed.")
        sha = main_head()
        build_env = {**os.environ, "TT_RELEASE_COMMIT": sha}
        build_env.pop("CLOUDFLARE_API_TOKEN", None)
        subprocess.run(["npm", "run", "verify"], check=True, cwd=ROOT / "worker", env=build_env)
    candidate = args.candidate or OUTPUT / "bundle/index.js"
    code = candidate.read_bytes()
    check_bundle(code.decode())
    config = None if args.candidate else json.loads((OUTPUT / "worker.config.json").read_text())
    if config:
        check_config(config)
    if args.offline:
        print("Verified production build contract.")
        return
    live = check_live(args.expected_version, code, config)
    if args.deploy:
        require(sha.encode() in code, "Missing source revision in Worker bundle.")
        deploy(sha, live, code, args.placement)


if __name__ == "__main__":
    main()
