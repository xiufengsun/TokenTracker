"""Bounded D1 operations for lossless hourly storage.

Send the statements as ONE D1 batch. Keep the returned primary key in memory
only. A cancelled pass can start over: committed rows are no longer in the
source. Neither token counts nor prices pass through the client.
"""

KEYS = ("user_id", "device_id", "source", "model", "hour_start")
KEY = ",".join(KEYS)
REVERSE = ",".join(k + " DESC" for k in KEYS)
MAX_PAGE = 1000


def page(limit, before, after=None):
    if not 1 <= limit <= MAX_PAGE or not isinstance(before, str) or not before:
        raise ValueError("Invalid page size or cutoff")
    params = [before, limit]
    where = ""
    if after is not None:
        if len(after) != len(KEYS) or not all(isinstance(k, str) for k in after):
            raise ValueError("Invalid cursor")
        where = f"WHERE ({KEY})>(?3,?4,?5,?6,?7)"
        params.extend(after)
    # Filter only AFTER LIMIT. Long stretches of hot data must never turn
    # an apparently small operation into a scan across the whole database.
    prefix = f"""WITH page AS MATERIALIZED (
        SELECT {KEY},updated_at FROM tokentracker_hourly {where} ORDER BY {KEY} LIMIT ?2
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
