# Dashboard display timezone

Settings → Appearance → Display timezone defaults to **System**. An explicit
IANA identifier (for example `Asia/Singapore` or `America/New_York`) is saved
locally under `tokentracker.display_timezone`; `system` follows the operating
system. This is a presentation and query-range preference, not a log rewrite.
The API continues to receive the timezone/offset that it already supports. Daily
usage ranges, trends, heatmap ranges, session grouping/filtering, date pickers,
quota reset labels, and subscription wall-clock inputs use that display zone.
Stored token buckets and billing/reset instants remain UTC; actual token totals
and costs are not recalculated by changing presentation. DST offsets are derived
per timestamp where an IANA zone is supported. The existing annual Wrapped API
still uses its legacy fixed-offset contract; no interpolation is performed.

## Native integration contract

The standalone web dashboard is covered here. Native tray applications need
to persist and mirror the same key before document creation and refresh their
own date-scoped summaries after changes. Windows should use the selected IANA
zone (convert Windows IDs with the platform APIs), capture the zone and current
instant once for a usage request, and discard results from a superseded zone.
Do not change provider timezone headers, subscription billing rules, sync
identity, log timestamps, or device/network timezone diagnostics. The selected
zone is distinct from actual provider reset time.
