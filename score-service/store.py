"""
Local storage (SQLite, via db.py): crowd history for the seasonality model, and the feature log used
to learn from real conditions later. No user IDs and no names are stored.
"""

import asyncio
import json
from datetime import datetime, timedelta, timezone

import db
from crowd_model import HISTORY_WEEKS, MAX_FITS_PER_CALL, current

FEATURE_LOG_DAYS = 90
_SCHEMA = (
    # one row per report of the backend, also when nobody was anywhere
    "CREATE TABLE IF NOT EXISTS crowd_snapshot (at TEXT PRIMARY KEY, total INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS crowd_count (at TEXT NOT NULL, hex TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (hex, at))",
    # at most one row per hex and hour, so map traffic cannot fill the disk
    "CREATE TABLE IF NOT EXISTS score_log (hex TEXT NOT NULL, hour TEXT NOT NULL, score REAL, zone TEXT, "
    "model TEXT, features TEXT, PRIMARY KEY (hex, hour))",
)


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


def _parse(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=timezone.utc)


async def init() -> None:
    async with db.get_db() as conn:
        for statement in _SCHEMA:
            await conn.execute(statement)
        await conn.commit()


async def add_observation(at: datetime, total: int, counts: dict) -> None:
    cutoff = _iso(at - timedelta(weeks=HISTORY_WEEKS + 1))
    async with db.get_db() as conn:
        await conn.execute("INSERT OR REPLACE INTO crowd_snapshot VALUES (?, ?)", (_iso(at), total))
        await conn.executemany(
            "INSERT OR REPLACE INTO crowd_count VALUES (?, ?, ?)",
            [(_iso(at), cell, n) for cell, n in counts.items() if n > 0],
        )
        await conn.execute("DELETE FROM crowd_snapshot WHERE at < ?", (cutoff,))
        await conn.execute("DELETE FROM crowd_count WHERE at < ?", (cutoff,))
        await conn.commit()


async def baselines(cells: list, now: datetime, min_total: int) -> dict:
    """hex -> baseline, only for hexes with enough history. Snapshots with too few users are ignored."""
    since = _iso(now - timedelta(weeks=HISTORY_WEEKS))
    async with db.get_db() as conn:
        async with conn.execute(
            "SELECT at FROM crowd_snapshot WHERE at >= ? AND total >= ?", (since, min_total)
        ) as cursor:
            moments = [row[0] for row in await cursor.fetchall()]
        if not moments:
            return {}
        wanted = set(cells)
        async with conn.execute("SELECT hex, at, n FROM crowd_count WHERE at >= ?", (since,)) as cursor:
            seen = {}
            async for cell, at, n in cursor:
                if cell in wanted:
                    seen.setdefault(cell, {})[at] = n

    parsed = [(at, _parse(at)) for at in moments]

    def work():
        out, budget = {}, [MAX_FITS_PER_CALL]
        for cell, counts in seen.items():  # a hex never seen has no pattern to learn
            found = current(cell, [(moment, counts.get(at, 0)) for at, moment in parsed], now, budget)
            if found:
                out[cell] = found
        return out

    return await asyncio.to_thread(work)  # fitting must not stall other requests


async def log_features(rows: list) -> None:
    """rows: (hex, moment, score, zone, model, features dict)"""
    if not rows:
        return
    now = max(row[1] for row in rows)
    async with db.get_db() as conn:
        await conn.executemany(
            "INSERT OR REPLACE INTO score_log VALUES (?, ?, ?, ?, ?, ?)",
            [(cell, _iso(at)[:13], score, zone, model, json.dumps(f)) for cell, at, score, zone, model, f in rows],
        )
        await conn.execute("DELETE FROM score_log WHERE hour < ?", (_iso(now - timedelta(days=FEATURE_LOG_DAYS))[:13],))
        await conn.commit()
