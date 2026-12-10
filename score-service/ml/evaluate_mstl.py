"""
How good is MSTL against the simple weekly median, on the (mock) station crowd data?

    .venv\\Scripts\\python ml\\evaluate_mstl.py

Walk forward through 2025: learn from the 8 weeks before, judge the following week, move on. Nothing
from the judged week is used. Planted anomalies tell whether each alarm was real.
The CUSUM setting is chosen on the first six stations and reported on the other six.
"""

import csv
import gzip
import json
import math
import os
import sys
from datetime import datetime, timedelta

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import seasonal  # noqa: E402
from crowd_model import HISTORY_WEEKS, baseline  # noqa: E402
from time_service import MUMBAI_TZ  # noqa: E402

SPIKE_Z = 3.0
HISTORY = HISTORY_WEEKS * seasonal.WEEK


def load():
    stations = {}
    with gzip.open(os.path.join(HERE, "data", "mstl_station_crowd_2025.csv.gz"), "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            at = datetime.fromisoformat(r["timestamp"])
            at = at if at.tzinfo else at.replace(tzinfo=MUMBAI_TZ)
            kind = r["anomaly_type"] if r["is_planted_anomaly"] in ("1", "True", "true") else ""
            stations.setdefault(r["station"], []).append((at, float(r["passengers"]), kind))
    return stations


def predictions(rows):
    """Per judged hour: (actual, mstl expected, mstl scale, median expected, median scale, kind)."""
    times = [r[0] for r in rows]
    values = np.array([r[1] for r in rows])
    out = []
    for week in range(HISTORY, len(rows) - seasonal.WEEK + 1, seasonal.WEEK):
        profile = seasonal.fit(values[week - HISTORY:week], times[week - HISTORY])
        for i in range(week, week + seasonal.WEEK):
            same_hour = [(times[j], values[j]) for j in range(i - HISTORY, week, seasonal.WEEK)]
            simple = baseline(same_hour, times[i])
            expected, scale = profile.expected(times[i])
            out.append((values[i], expected, scale, simple["expected"], simple["scale"], rows[i][2]))
    return out


def error(out, column):
    """Weighted absolute percentage error on ordinary hours."""
    normal = [o for o in out if not o[5]]
    return sum(abs(o[0] - o[column]) for o in normal) / sum(o[0] for o in normal)


def spikes(out, column):
    flags = np.array([abs(o[0] - o[column]) / o[column + 1] > SPIKE_Z and abs(o[0] - o[column]) > 20 for o in out])
    kinds = np.array([o[5] for o in out])
    result = {"precision": float((kinds[flags] != "").mean()) if flags.any() else 0.0,
              "false_alarm_rate": float(flags[kinds == ""].mean())}
    for kind in ("surge", "disruption", "slow_buildup"):
        result[f"recall_{kind}"] = float(flags[kinds == kind].mean()) if (kinds == kind).any() else math.nan
    return result


def at_equal_false_alarms(sets, column, rate=0.05):
    """Each method gets the threshold at which it is wrong on `rate` of ordinary hours: a fair contest."""
    recall = {k: [] for k in ("surge", "disruption", "slow_buildup")}
    for out in sets:
        z = np.array([abs(o[0] - o[column]) / o[column + 1] for o in out])
        kinds = np.array([o[5] for o in out])
        flags = z > np.quantile(z[kinds == ""], 1 - rate)
        for kind, found in recall.items():
            found.append(float(flags[kinds == kind].mean()) if (kinds == kind).any() else math.nan)
    return {f"recall_{k}": float(np.nanmean(v)) for k, v in recall.items()}


def cusum_alarms(out, slack, alarm):
    z = np.array([(o[0] - o[1]) / o[2] for o in out])
    flags, total = np.zeros(len(out), bool), 0.0
    recent = []
    for i, value in enumerate(z):
        recent = (recent + [min(value, seasonal.CUSUM_CLIP) - slack])[-seasonal.CUSUM_HOURS:]
        total = 0.0
        for step in recent:
            total = max(0.0, total + step)
        flags[i] = total > alarm
    return flags


def cusum_score(sets, slack, alarm):
    hit = missed = false = normal = 0
    for out in sets:
        flags, kinds = cusum_alarms(out, slack, alarm), np.array([o[5] for o in out])
        hit += int(flags[kinds == "slow_buildup"].sum())
        missed += int((~flags[kinds == "slow_buildup"]).sum())
        false += int(flags[kinds == ""].sum())
        normal += int((kinds == "").sum())
    return {"recall_slow_buildup": hit / max(1, hit + missed), "false_alarm_rate": false / normal}


def mean(rows, key):
    return float(np.nanmean([r[key] for r in rows]))


def main():
    stations = load()
    names = sorted(stations)
    everything = {name: predictions(stations[name]) for name in names}

    report = {"data": "synthetic", "stations": len(names), "methods": {}}
    for label, column in (("weekly median", 3), ("MSTL", 1)):
        found = [spikes(everything[n], column) for n in names]
        report["methods"][label] = {
            "error": float(np.mean([error(everything[n], column) for n in names])),
            **{key: mean(found, key) for key in found[0]},
            "at_5_percent_false_alarms": at_equal_false_alarms([everything[n] for n in names], column),
        }

    tune, test = [everything[n] for n in names[:6]], [everything[n] for n in names[6:]]
    grid = [(s, a) for s in (0.5, 1.0, 1.5) for a in (4.0, 6.0, 8.0, 12.0)]
    scored = [(cusum_score(tune, s, a), s, a) for s, a in grid]
    allowed = [x for x in scored if x[0]["false_alarm_rate"] <= 0.02] or scored
    best = max(allowed, key=lambda x: x[0]["recall_slow_buildup"] - 5 * x[0]["false_alarm_rate"])
    report["cusum"] = {"slack": best[1], "alarm": best[2], "on_tuning_stations": best[0],
                       "on_test_stations": cusum_score(test, best[1], best[2])}

    print(json.dumps(report, indent=2))
    with open(os.path.join(HERE, "model", "mstl_report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)


if __name__ == "__main__":
    main()
