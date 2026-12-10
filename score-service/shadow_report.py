"""
What engine v2 would have shown, compared with what users saw, from the feature log.

    .venv\\Scripts\\python shadow_report.py

A plain script (not part of the web service), so ordinary blocking sqlite3 is fine here.
"""

import json
import sqlite3
from collections import Counter

import db

ZONES = ["GREEN", "YELLOW", "ORANGE", "RED"]


def summarise(rows: list) -> dict:
    """rows: (v1, v1_zone, v2, v2_zone, features json). Pure, so it can be tested."""
    rows = [r for r in rows if r[0] is not None and r[2] is not None]
    moves = Counter((r[1], r[3]) for r in rows)
    return {
        "rows": len(rows),
        "same_zone": sum(n for (a, b), n in moves.items() if a == b),
        "higher": sum(n for (a, b), n in moves.items() if ZONES.index(b) > ZONES.index(a)),
        "lower": sum(n for (a, b), n in moves.items() if ZONES.index(b) < ZONES.index(a)),
        "moves": moves,
        "biggest": sorted(rows, key=lambda r: -abs(r[2] - r[0]))[:5],
    }


def main():
    try:
        conn = sqlite3.connect(f"file:{db.DB_PATH}?mode=ro", uri=True)
        rows = conn.execute("SELECT v1, v1_zone, v2, v2_zone, features FROM feature_log").fetchall()
        history = conn.execute("SELECT COUNT(*) FROM crowd_snapshot").fetchone()[0]
    except sqlite3.OperationalError:
        print("No log yet. Run the service from this folder and open the map first.")
        return

    report = summarise(rows)
    if not report["rows"]:
        print("The log is empty. Open the map with the service running first.")
        return
    total = report["rows"]
    print(f"{total} scored hex-hours. Crowd snapshots stored: {history}.")
    print(f"Same zone {100 * report['same_zone'] / total:.1f}%   v2 higher {100 * report['higher'] / total:.1f}%   "
          f"v2 lower {100 * report['lower'] / total:.1f}%\n")
    print("Today's zone (rows) against v2 zone (columns):")
    print(" " * 8 + "".join(f"{z:>8}" for z in ZONES))
    for a in ZONES:
        print(f"{a:8}" + "".join(f"{report['moves'].get((a, b), 0):>8}" for b in ZONES))
    print("\nLargest differences:")
    for v1, z1, v2, z2, features in report["biggest"]:
        f = json.loads(features)
        print(f"  {v1:5.1f} {z1:6} -> {v2:5.1f} {z2:6}  night={f['night']} isolation={f['isolation']} "
              f"crime={f['crime']} acute={f['acute']}")


if __name__ == "__main__":
    main()
