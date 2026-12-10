"""
The situations used to judge engine v2, for the team to approve.

    .venv\\Scripts\\python scenarios.py

Each row names a real hex, the conditions, and the zone we expect. Weather, news, crowd and reports
are fixed values here, so the output is the same on every run and needs no network.
"""

from datetime import datetime, timedelta, timezone

import engine_v2
import score_engine
from models import CommunityReport

BANDRA = (19.0596, 72.8295)          # high recorded crime, police and hospital close
QUIET = (19.104832, 72.998809)       # lowest crime, police and hospital close
REMOTE = (19.244985, 72.923701)      # high crime, police and hospital about 5 km away

NOON = datetime(2026, 12, 9, 6, 30, tzinfo=timezone.utc)    # Wednesday 12:00 in Mumbai
ONE_AM = datetime(2026, 12, 9, 19, 30, tzinfo=timezone.utc)  # Thursday 01:00 in Mumbai
CLEAR, HEAVY_RAIN = 10.0, 80.0


def reports(now, category="Assault", severity=4, witnesses=3, verified=True, hours_old=0.5):
    return [
        CommunityReport(severity=severity, timestamp=now - timedelta(hours=hours_old), verified=verified,
                        id=category, category=category)
        for _ in range(witnesses)
    ]


# a station at 6 pm that normally holds about 30 app users
USUAL_30 = {"expected": 30.0, "scale": 5.5, "weeks": 6, "confidence": 1.0}


def case(name, expected, place=BANDRA, now=NOON, **conditions):
    return {"name": name, "expected": expected, "place": place, "now": now, "conditions": conditions}


SCENARIOS = [
    case("Quiet low-crime area, noon", {"GREEN"}, QUIET, activity=0.6),
    case("Quiet low-crime area, 1 AM, empty", {"GREEN", "YELLOW"}, QUIET, ONE_AM, activity=0.0),
    case("High-crime area, noon, busy", {"GREEN", "YELLOW"}, activity=0.8),
    case("High-crime area, 1 AM, people around", {"YELLOW"}, now=ONE_AM, activity=0.8),
    case("High-crime area, 1 AM, empty", {"YELLOW", "ORANGE"}, now=ONE_AM, activity=0.0),
    case("Remote high-crime, noon, empty", {"YELLOW"}, REMOTE, activity=0.0),
    case("Remote high-crime, 1 AM, empty", {"ORANGE"}, REMOTE, ONE_AM, activity=0.0),
    case("Remote high-crime, 1 AM, heavy rain", {"ORANGE", "RED"}, REMOTE, ONE_AM, activity=0.0, weather=HEAVY_RAIN),
    case("Quiet area, noon, confirmed assault", {"ORANGE"}, QUIET, activity=0.6, reports=reports(NOON)),
    case("High-crime, 1 AM, confirmed assault", {"RED"}, now=ONE_AM, activity=0.0, reports=reports(ONE_AM)),
    case("Quiet area, noon, UNCONFIRMED reports", {"GREEN"}, QUIET, activity=0.6, reports=reports(NOON, verified=False)),
    case("Same assault, 20 hours old", {"GREEN", "YELLOW"}, QUIET, activity=0.6, reports=reports(NOON, hours_old=20)),
    case("Station with its usual crowd (30)", {"GREEN", "YELLOW"}, crowd=30, baseline=USUAL_30),
    case("Same station, empty when it is usually full", {"YELLOW", "ORANGE"}, crowd=0, baseline=USUAL_30),
    case("Same station, crush (90)", {"ORANGE"}, crowd=90, baseline=USUAL_30),
    case("Outside the covered area", {"UNKNOWN"}, (28.61, 77.21)),
]


def run(scenario):
    """(v1 result, v2 result) for one scenario."""
    c, (lat, lng), now = scenario["conditions"], scenario["place"], scenario["now"]
    weather, listed = c.get("weather", CLEAR), c.get("reports", [])
    old = score_engine.compute_score(lat, lng, c.get("crowd"), listed, weather, 0.0, now=now)
    new = engine_v2.compute(
        lat, lng, c.get("crowd"), listed, weather, {"available": True, "delta": 0.0}, now=now,
        activity=c.get("activity"), baseline=c.get("baseline"),
    )
    return old, new


def main():
    def show(r):
        return "UNKNOWN" if r["score"] is None else f"{r['score']:5.1f} {r['zone']}"

    print(f"{'Situation':44} {'Expected':14} {'Today (v1)':13} {'New (v2)':13}      Why (v2)")
    print("-" * 140)
    wrong = 0
    for s in SCENARIOS:
        old, new = run(s)
        ok = new["zone"] in s["expected"]
        wrong += not ok
        why = (new.get("highlights") or ["-"])[0]
        expected = "/".join(sorted(s["expected"], key=["UNKNOWN", "GREEN", "YELLOW", "ORANGE", "RED"].index))
        print(f"{s['name']:44} {expected:14} {show(old):13} {show(new):13} {'ok ' if ok else 'NO '}  {why}")
    print("-" * 140)
    print(f"{len(SCENARIOS) - wrong} of {len(SCENARIOS)} match the expected zone.")


if __name__ == "__main__":
    main()
