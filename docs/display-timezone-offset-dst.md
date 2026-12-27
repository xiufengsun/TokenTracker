# Display timezone: UTC offset slider + automatic DST

Local display preference only. Stored UTC token logs, official UTC account daily
buckets, quota reset instants and raw timestamps are never rewritten.

## Setting contract (backward compatible)

`localStorage['tokentracker.display_timezone']` and native
`native-settings.json` → `DisplayTimeZone` share one value:

| Value | Semantics |
|---|---|
| `system` | Follow the system IANA rule (default; legacy compatible). |
| Valid IANA id (e.g. `Asia/Shanghai`, `Europe/Athens`) | Historical/DST-aware rule for each instant; legacy compatible. |
| `fixed:<signedMinutes>` | Explicit constant UTC offset, `-720..+840` minutes in 15-minute steps (UTC−12..UTC+14). No regional DST, never uses inverted `Etc/GMT` ids. |

Invalid or unknown values normalize to `system` on read; explicit UI writes
reject invalid input and keep the current preference. Old clients that do not
recognize `fixed:...` fall back to `system` without corrupting existing data.

## UI

- Horizontal range slider from UTC−12 to UTC+14 in 15-minute steps, main label
  `UTC` / `UTC+2` / `UTC-5` / `UTC+5:30` / `UTC+5:45`, 300 ms debounce on
  commit (no Save button), live preview while dragging.
- Representative regions for the shown offset (2–4 examples plus `+N`), derived
  from Intl/CLDR metadata for the actual instant; no invented country claims,
  `Custom offset` when no representative region uses that offset.
- Separate **Automatic daylight saving time** switch:
  - Off: explicit fixed offset; pre-filled from the currently effective offset
    when switching off, with constant-offset semantics.
  - On: select a concrete region/IANA rule or Follow system; effective offset is
    computed per historical date, never by adding one hour mechanically.
  - Explicit **Manual adjustment** buttons `+1 hour` / `+30 min` switch to a
    fixed offset and are labelled as manual, never as a region's full-year DST.
- Keyboard/touch accessible via native range/checkbox/select controls; advanced
  region search retained.

## Terminology (aligned with existing copy)

| Locale | Time zone | System time zone | UTC offset | DST |
|---|---|---|---|---|
| en | Time zone | System time zone | UTC offset | Daylight saving time (DST) |
| zh | 时区 | 跟随系统时区 | UTC 偏移量 | 夏令时 |
| zh-TW | 時區 | 跟隨系統時區 | UTC 偏移量 | 夏令時間 |
| ja | タイムゾーン | システムのタイムゾーン | UTC オフセット | 夏時間 |
| ko | 시간대 | 시스템 시간대 | UTC 오프셋 | 일광 절약 시간제(서머타임) |
| de | Zeitzone | Systemzeitzone | UTC-Abweichung | Sommerzeit |
| fr | Fuseau horaire | Fuseau horaire du système | Décalage UTC | Heure d’été |

## Verification and boundaries

- Node contract probe (`temp/t14_timezone_probe.cjs`): 42 assertions including
  winter/summer Athens vs fixed +2, 15-minute/half-hour/45-minute/extreme
  offsets, southern hemisphere, legacy migration, day keys, wall-time parsing,
  cache keys and region examples.
- C# reflection runner: `DisplayTimeZoneTests` 31/31, bridge/poller 25/25.
- Vitest component tests and `vite build` were **not** run in this sandbox (no
  `dashboard/node_modules`; offline cache incomplete).
- Real WebView2 / native cold-launch interop remains to be verified manually by
  xinru; no GUI was launched and no real user logs/settings were read.

## Caller integration (T14 review follow-up)

- `formatDisplayInstant(date, options, locale)` is the single absolute-instant
  formatter. Fixed offsets shift the instant by the offset and format with a UTC
  calendar, then append the real label (`UTC+2`, `UTC+5:45`, `UTC-3:30`) — never
  relabelling it as UTC and never falling back to the system zone. IANA/system
  keep historical DST rules. Callers updated: `session-format.js`,
  `LocalLimitProfiles.jsx`, `AppearanceSection.jsx`, `LocalDataSection.jsx`,
  `CloudBillingParts.jsx`, `LimitsPage.jsx`, `ServiceStatusPage.jsx`,
  `quota.jsx`, `DeviceUsageCard.jsx`, `SubscriptionSettingsCard.jsx`,
  `usage-limits-reset-bank.js`, `UsageLimitsPanel.jsx`.
- `SubscriptionSettingsCard` wall-time parsing/display uses `displayWallTime`
  and `parseDisplayWallTime(value)` without an explicit `getBrowserTimeZone() ||
  "UTC"` fallback, so fixed offsets parse as their own wall clock; stored
  timestamps and quota reset instants are unchanged.
- API layers (`sessions-api.ts`, `ContextBreakdownPanel.jsx`, usage/trend hooks,
  `use-achievements`, leaderboard) send `tz_offset_minutes` and omit `tz` when
  fixed (`getBrowserTimeZone()` returns `null`); the local API uses the offset
  branch when `tz` is absent. Official UTC account buckets are unchanged.
- Native Windows: `DisplayTimeZone.Resolve` creates a constant custom offset
  (no DST rules); `UsagePoller.TimeZoneQuery` sends only `tz_offset_minutes`
  for fixed preferences; `QuotaTimeZoneBridge`/seed scripts mirror the
  `fixed:<minutes>` value into WebView localStorage.
- T12 integration note: `localDailyTotals(rows, now, timeZone)` in the T12
  candidate formats with an IANA `Intl.DateTimeFormat`. When merging T14, add
  an `offsetMinutes` path for fixed display preferences:
  `dayKey = fixed ? stamp => getLocalDayKey({ date: new Date(stamp), offsetMinutes }) : dateKey`
  and keep `dailyTotals` (official UTC buckets) untouched. The T14 branch does
  not modify T12 files to avoid concurrent edits.
