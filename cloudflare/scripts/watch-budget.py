"""Read-only checks for the existing freshness workflow. Logs are public.

Never print credentials, response bodies, customer identifiers or exact bills.
Keep the two credential sets in separate Actions steps.
"""
import argparse
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import math
import os
from pathlib import Path
from statistics import median
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

spec = importlib.util.spec_from_file_location("release", Path(__file__).with_name("check-report-deployment.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def require(ok):
    if not ok:
        raise ValueError("Incomplete health telemetry")


def read(req):
    for delay in (0, 2, 5):
        if delay:
            time.sleep(delay)
        try:
            with build_opener(NoRedirect()).open(req, timeout=25) as r:
                return json.load(r)
        except HTTPError as error:
            if error.code != 429 and error.code < 500:
                raise
        except (TimeoutError, URLError):
            pass
    raise RuntimeError("Metrics unavailable")


def maintenance_request():
    # Request a short-lived, audience-bound identity from the GitHub runner.
    # Never forward the runner credential to the Worker or follow redirects.
    url = os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"]
    parsed = urlsplit(url)
    require(parsed.scheme == "https" and (parsed.hostname or "").endswith(".actions.githubusercontent.com")
            and parsed.port in (None, 443) and not parsed.username and not parsed.password and not parsed.fragment)
    query = urlencode({"audience": "https://api.tokentracker.cc/maintenance"})
    token = read(Request(url + ("&" if parsed.query else "?") + query, headers={
        "Authorization": "Bearer " + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],
    }))["value"]
    require(isinstance(token, str) and token.count(".") == 2 and len(token) <= 16_384)
    return Request("https://api.tokentracker.cc/functions/tokentracker-leaderboard-refresh?maintenance=1",
                   headers={"x-tt-maintenance-identity": token, "User-Agent": "TokenTracker-Maintenance/1.0"})


def numeric(value):
    require(type(value) in (int, float) and math.isfinite(value) and value >= 0)
    return value


def parse_time(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(parsed.tzinfo is not None)
    return parsed


def age(now, value):
    elapsed = now - parse_time(value)
    require(elapsed >= -timedelta(minutes=5))
    return elapsed


def assess_maintenance(data, now):
    observed = parse_time(data["observed_at"])
    require(data["version"] == 1 and abs((observed - now).total_seconds()) < 300)
    require(data["cutoff"] == (observed - timedelta(days=2)).date().isoformat())
    issues, warnings = [], []
    page, daily, reports = data["page"], data["daily"], data["reports"]
    require(numeric(page["eligible"]) <= numeric(page["scanned"]) <= 160)
    require(0 < numeric(data["primary_bytes"]) and len(daily) <= 7)
    require(page["paused"] in (0, 1) and page["active"] in (0, 1))
    limit = numeric(data["daily_limit"])
    require(limit > 0)
    for row in daily:
        require(numeric(row["packed"]) <= limit and
                numeric(row["full_batches"]) <= numeric(row["batches"]) and
                numeric(row["ticks"]) <= row["batches"] and
                parse_time(row["checked_at"]).date().isoformat() == row["day"])
    if data["primary_bytes"] >= release.STORAGE_WARNING:
        issues.append("Production D1 has reached the account storage warning threshold")
    if page["paused"] or not page["active"]:
        issues.append("Hourly maintenance is paused or inactive")
    if not daily or age(now, daily[0]["checked_at"]) > timedelta(hours=2):
        issues.append("No recent idle maintenance receipt")
    if page["eligible"]:
        since = parse_time(data["cutoff"] + "T00:00:00Z") - parse_time(page["oldest_eligible_at"])
        if since > timedelta(days=1):
            issues.append("Eligible history is over one additional day behind")
        if daily and daily[0]["day"] == now.date().isoformat() and daily[0]["packed"] >= limit:
            warnings.append("The daily history cap is full with eligible rows outstanding")
    if not reports["community_at"] or age(now, reports["community_at"]) > timedelta(hours=2):
        issues.append("Community publication is stale")
    completed, started = reports["badges_completed_at"], reports["badges_started_at"]
    if not completed or age(now, completed) > timedelta(hours=7):
        issues.append("No successful badge refresh in the last seven hours")
    elif started and parse_time(started) > parse_time(completed) and age(now, started) > timedelta(minutes=35):
        issues.append("Badge refresh did not complete after the recovery interval")
    if reports.get("badge_failure_at") and age(now, reports["badge_failure_at"]) < timedelta(hours=6):
        warnings.append("A badge refresh failed recently. Check the private maintenance status")
    # Staged parts are reused. This is a conservative high-water mark,
    # independent of older community cache boundaries and partial attempts.
    if numeric(reports["range_high_water"]) >= 360:
        warnings.append("Rehearse larger badge and lifetime workloads against the D1 invocation limit")
    if reports["requested_at"] and age(now, reports["requested_at"]) > timedelta(hours=1):
        issues.append("A deferred report has waited more than an hour")
    if numeric(reports["pending_capped"]) >= 257:
        warnings.append("Review the report repair queue")
    return issues, warnings


def assess_account(data, end, day):
    start, renewal = release.billing_window(end, day)
    issues, warnings = [], []
    sizes = data["sizes"]
    require(0 < len(sizes) <= 100 and len({r["dimensions"]["databaseId"] for r in sizes}) == len(sizes))
    inventory = {r["dimensions"]["databaseId"] for r in sizes}
    require(all(inventory))
    stored = sum(numeric(r["max"]["databaseSizeBytes"]) for r in sizes)
    require(stored > 0)
    if stored >= release.STORAGE_WARNING:
        issues.append("Account D1 storage reached 4.75 GB")
    elif stored >= 4_500_000_000:
        warnings.append("Account D1 storage reached 90% of the included volume")

    # Four days of one-time maintenance can dominate a seven-day median.
    # Keep the short-term signal, and check it against a second week before
    # treating it as sustained. Every write still counts against the cycle.
    dates = {(end.date() - timedelta(days=i)).isoformat() for i in range(1, 8)}
    fortnight = {(end.date() - timedelta(days=i)).isoformat() for i in range(1, 15)}
    # Forecast only for databases still present, using complete, comparable
    # days. Deleted rehearsal databases should not look like freed headroom.
    historical = {date: {} for date in dates}
    require(0 < len(data["storage"]) <= 700)
    for row in data["storage"]:
        dim = row["dimensions"]
        db = dim["databaseId"]
        bucket = historical[dim["date"]]
        require(db and db not in bucket)
        bucket[db] = numeric(row["max"]["databaseSizeBytes"])
    if any(set(bucket) - inventory for bucket in historical.values()):
        warnings.append("D1 inventory changed. Check for missing storage samples")
    trend = [sum(bucket[k] for k in inventory) for _, bucket in sorted(historical.items())
             if inventory <= bucket.keys()]
    if len(trend) == 7:
        growth = median(b - a for a, b in zip(trend, trend[1:]))
        if stored < release.STORAGE_WARNING <= stored + growth * 30:
            warnings.append("Account D1 storage is on pace to reach 4.75 GB within 30 days")
    else:
        warnings.append("Insufficient comparable D1 storage days for a growth forecast")
    previous = {}
    for group, keys in (("dailyD1", ("rowsRead", "rowsWritten")), ("dailyWorkers", ("requests", "cpuTimeUs"))):
        rows = data[group]
        require(len(rows) == 14 and {r["dimensions"]["date"] for r in rows} == fortnight)
        for key in keys:
            daily = {r["dimensions"]["date"]: numeric(r["sum"][key]) for r in rows}
            previous[key] = (median(daily[date] for date in dates), median(daily.values()))
            # Medians hide a single import. Fail for the day after it instead.
            latest = daily[max(dates)]
            if latest * 10 >= release.ALLOWANCES[key][1] and latest >= 3 * previous[key][1]:
                issues.append(release.ALLOWANCES[key][0] + " used a tenth of the monthly allowance in one day")
    for key, (label, limit) in release.ALLOWANCES.items():
        group = "cost" if key in ("rowsRead", "rowsWritten") else "workers"
        used = 0
        if end - start >= timedelta(minutes=10):
            require(len(data[group]) == 1)
            used = numeric(data[group][0]["sum"][key])
        days_left = (renewal - end).total_seconds() / 86400
        short, long = (used + pace * days_left for pace in previous[key])
        # An earlier import cannot be undone. While the usual pace fits a full
        # cycle, keep reporting its cost without masking new failures.
        findings = warnings if max(previous[key]) * 31 <= limit else issues
        if used >= limit:
            findings.append(label + " allowance exhausted")
        elif min(short, long) > limit:
            findings.append(label + " forecast is over the current cycle allowance on both trends")
        elif short > limit:
            warnings.append(label + " seven-day pace is over budget. Check recent spikes or imports")
        elif long > limit:
            warnings.append(label + " two-week pace is over budget. Confirm the recent slowdown persists")
        elif max(short, long) >= 0.9 * limit:
            warnings.append(label + " forecast is above 90% of the current cycle allowance")

    require(len(data["service"]) == 1 and len(data["bad"]) <= 1 and len(data["cron"]) == 1)
    service, cron = data["service"][0], data["cron"][0]["sum"]
    requests = numeric(service["sum"]["requests"])
    require(requests > 0)
    failures = numeric(data["bad"][0]["sum"]["requests"]) if data["bad"] else 0
    errors = numeric(service["sum"]["errors"])
    if max(errors, failures) >= 5 or max(errors, failures) * 100 >= requests:
        issues.append("Check production 5xx responses and Worker errors")
    elif failures or errors:
        warnings.append("Production recorded an HTTP 5xx or Worker error")
    if numeric(service["quantiles"]["requestDurationP95"]) >= 1_000_000:
        warnings.append("Hourly P95 across all production requests reached one second")
    if numeric(cron["errors"]) or numeric(cron["requests"]) < 25:
        issues.append("Check failed or missing scheduled invocations")
    return issues, warnings


def query_account(now, day):
    require(1 <= day <= 31)
    end = (now - timedelta(minutes=10)).replace(second=0, microsecond=0)
    last_day = end.replace(hour=0, minute=0)
    start, _ = release.billing_window(end, day)
    variables = {"account": os.environ["CLOUDFLARE_ACCOUNT_ID"]}
    for key, date in (("week", last_day - timedelta(days=7)), ("fortnight", last_day - timedelta(days=14)),
                      ("midnight", last_day),
                      ("hour", end - timedelta(hours=1)), ("start", start), ("end", end)):
        variables[key] = date.strftime("%Y-%m-%dT%H:%M:%SZ")
    query = """query($account:string!, $week:Time!, $fortnight:Time!, $midnight:Time!, $hour:Time!, $start:Time!, $end:Time!) {
      viewer { accounts(filter:{accountTag:$account}) {
        sizes:d1StorageAdaptiveGroups(limit:101,filter:{datetime_geq:$hour,datetime_lt:$end}) {
          dimensions {databaseId} max {databaseSizeBytes}
        }
        storage:d1StorageAdaptiveGroups(limit:701,filter:{datetime_geq:$week,datetime_lt:$midnight}) {
          dimensions {date databaseId} max {databaseSizeBytes}
        }
        dailyD1:d1AnalyticsAdaptiveGroups(limit:15,filter:{datetime_geq:$fortnight,datetime_lt:$midnight}) {
          dimensions {date} sum {rowsRead rowsWritten}
        }
        dailyWorkers:workersInvocationsAdaptive(limit:15,filter:{datetime_geq:$fortnight,datetime_lt:$midnight}) {
          dimensions {date} sum {requests cpuTimeUs}
        }
        cost:d1AnalyticsAdaptiveGroups(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}) {
          sum {rowsRead rowsWritten}
        }
        workers:workersInvocationsAdaptive(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}) {
          sum {requests cpuTimeUs}
        }
        service:workersInvocationsAdaptive(limit:1,filter:{scriptName:"tokentracker-api",eventType:"fetch",
          datetime_geq:$hour,datetime_lt:$end}) {
          sum {requests errors} quantiles {requestDurationP95}
        }
        bad:workersInvocationsAdaptive(limit:1,filter:{scriptName:"tokentracker-api",eventType:"fetch",
          httpResponseStatus_geq:500,httpResponseStatus_lt:600,datetime_geq:$hour,datetime_lt:$end}) {
          sum {requests}
        }
        cron:workersInvocationsAdaptive(limit:1,filter:{scriptName:"tokentracker-api",eventType:"cron",
          datetime_geq:$hour,datetime_lt:$end}) {
          sum {requests errors}
        }
      } }
    }"""
    data = read(Request("https://api.cloudflare.com/client/v4/graphql",
                        data=json.dumps({"query": query, "variables": variables}).encode(),
                        headers={"Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"],
                                 "Content-Type": "application/json"}))
    require(not data.get("errors"))
    accounts = data["data"]["viewer"]["accounts"]
    require(len(accounts) == 1)
    return assess_account(accounts[0], end, day)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--maintenance", action="store_true")
    mode.add_argument("--account", action="store_true")
    parser.add_argument("--billing-day", type=int)
    args = parser.parse_args()
    now = datetime.now(timezone.utc)
    try:
        if args.account:
            issues, warnings = query_account(now, args.billing_day)
        else:
            issues, warnings = assess_maintenance(read(maintenance_request()), now)
    except HTTPError as error:
        raise SystemExit(f"::error::Health request failed with HTTP {error.code}") from None
    except Exception:
        raise SystemExit("::error::Incomplete health data. Check service access and analytics coverage.") from None
    for warning in warnings:
        print("::warning::" + warning)
    for issue in issues:
        print("::error::" + issue)
    if issues:
        raise SystemExit(1)
    print("Health check completed.")


if __name__ == "__main__":
    main()
