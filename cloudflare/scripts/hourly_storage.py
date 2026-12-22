"""Bounded D1 operations for lossless hourly storage.

Send the statements as ONE D1 batch. Keep the returned primary key in memory
only. A cancelled pass can start over: committed rows are no longer in the
source. Neither token counts nor prices pass through the client.
"""

KEYS = ("user_id", "device_id", "source", "model", "hour_start")
KEY = ",".join(KEYS)
REVERSE = ",".join(k + " DESC" for k in KEYS)
MAX_PAGE = 1000
MAX_GROUP = 4 * MAX_PAGE


def page(limit, before, after=None):
    return _page(limit, before, after, offset=0)


def _page(limit, before, after, *, offset):
    if type(limit) is not int or not 1 <= limit <= MAX_PAGE or not isinstance(before, str) or not before:
        raise ValueError("Invalid page size or cutoff")
    if type(offset) is not int or offset not in range(0, MAX_GROUP, MAX_PAGE):
        raise ValueError("Invalid page offset")
    params = [before, limit]
    where = ""
    if after is not None:
        if not isinstance(after, (list, tuple)) or len(after) != len(KEYS) or not all(isinstance(k, str) for k in after):
            raise ValueError("Invalid cursor")
        where = f"WHERE ({KEY})>(?3,?4,?5,?6,?7)"
        params.extend(after)
    # Filter only AFTER LIMIT. Long stretches of hot data must never turn
    # an apparently small operation into a scan across the whole database.
    skip = f" OFFSET {offset}" if offset else ""
    prefix = f"""WITH page AS MATERIALIZED (
        SELECT {KEY},updated_at FROM tokentracker_hourly {where} ORDER BY {KEY} LIMIT ?2{skip}
      ), candidate AS (
        SELECT {KEY},(updated_at<?1 AND hour_start<?1 AND hour_start>='1970'
          AND hour_start IS strftime('%Y-%m-%dT%H:%M:%S',substr(hour_start,1,19))
            ||printf('.%06dZ',CAST(substr(hour_start,21,6) AS INTEGER))) AS eligible
        FROM page
      )"""
    return [
        {"sql": prefix + f""" SELECT {KEY},count(*) OVER () AS scanned,
          sum(eligible) OVER () AS packed FROM candidate ORDER BY {REVERSE} LIMIT 1""", "params": params},
        {"sql": prefix + f" INSERT INTO hourly_pack SELECT {KEY} FROM candidate WHERE eligible", "params": params},
    ]


def result(batch):
    if len(batch) != 2 or not all(r["success"] for r in batch):
        raise RuntimeError("Incomplete hourly transaction")
    if not batch[0]["results"]:
        return None, 0, 0
    row, = batch[0]["results"]
    if not 0 <= row["packed"] <= row["scanned"] <= MAX_PAGE:
        raise RuntimeError("Invalid page result")
    return tuple(row[k] for k in KEYS), row["scanned"], row["packed"]


def grouped_page(limit, before, after):
    """Build ONE atomic batch of up to four pages, using the same lower bound.

    Pack each upper range before the one below it. Removing lower keys first
    would shift the offset and skip records. Hot keys remain in the source.
    """
    if type(limit) is not int or not 1 <= limit <= MAX_GROUP or after is None:
        raise ValueError("Invalid group size or missing keyset cursor")
    statements = []
    for offset in reversed(range(0, limit, MAX_PAGE)):
        statements.extend(_page(min(MAX_PAGE, limit - offset), before, after, offset=offset))
    return statements


def grouped_result(batch):
    if not batch or len(batch) % 2 or len(batch) > 2 * (MAX_GROUP // MAX_PAGE):
        raise RuntimeError("Incomplete hourly group")
    cursor = previous = None
    scanned = packed = 0
    for i in range(0, len(batch), 2):
        key, seen, moved = result(batch[i:i+2])
        if previous is not None and (seen != MAX_PAGE or key is None or key >= previous):
            raise RuntimeError("Unordered hourly group")
        if cursor is None:
            cursor = key
        previous = key
        scanned += seen
        packed += moved
    return cursor, scanned, packed
