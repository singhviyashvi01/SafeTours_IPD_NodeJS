"""
Train the gradient-boosting model from "A or B?" answers and zone ratings.

    .venv\\Scripts\\python ml\\train.py

Input (ml/data/): gb_pairwise_comparisons_2500.csv and gb_zone_ratings_800.csv. They are MOCK today.
Replace them with real survey answers in the same columns and run this again.

The situations are described in raw terms (place, time, rain, people, reports). They are turned into
model features by the same functions the live engine uses, so training and serving cannot drift apart.

Model: pairwise gradient boosting. For a pair (a, b) the probability that a is more dangerous is
sigmoid(f(a) - f(b)), and f is a sum of trees (a Bradley-Terry model with trees instead of weights).
"""

import csv
import json
import math
import os
import sys
from datetime import datetime, timedelta, timezone

import lightgbm as lgb
import numpy as np
from scipy.optimize import minimize

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

import risk_model  # noqa: E402
import score_engine  # noqa: E402
from hex_data import HEX_LOOKUP  # noqa: E402
from models import CommunityReport  # noqa: E402
from news_service import normalize_news_delta  # noqa: E402

DATA = os.path.join(HERE, "data")
SEED = 7
ENSEMBLE = 5
ROUNDS = 250
PARAMS = {
    "learning_rate": 0.04, "num_leaves": 12, "max_depth": 4, "min_data_in_leaf": 40, "lambda_l2": 2.0,
    "feature_fraction": 0.9, "monotone_constraints": [1] * len(risk_model.FEATURES),
    "monotone_constraints_method": "advanced", "verbosity": -1, "deterministic": True,
    "force_col_wise": True, "num_threads": 2,
}
# share of rows in which a factor is hidden while training, so the model can cope when a feed is down
HIDE = {("weather",): 0.08, ("news",): 0.08, ("community_reports",): 0.05, ("crowd", "isolation"): 0.3}
ZONE_SCORES = (30.0, 55.0, 75.0)  # the service's existing zone limits


def weather_value(rain_mm: float) -> float:
    """Rain intensity on the same 0-100 scale as weather_service's OpenWeather conditions."""
    if rain_mm <= 0:
        return 10.0
    return 40.0 if rain_mm < 2.5 else 50.0 if rain_mm < 7.6 else 70.0 if rain_mm < 25 else 80.0


def draft(row: dict, prefix: str = "") -> dict:
    """The live engine's own preparation of one situation."""
    get = lambda name: row[prefix + name]
    record = HEX_LOOKUP[get("hex_id")]
    now = datetime.fromisoformat(get("timestamp")).astimezone(timezone.utc)
    count = int(get("people_around"))
    reports = [
        CommunityReport(severity=int(get("worst_report_severity")), timestamp=now - timedelta(hours=1),
                        verified=True, id="r", category="Incident")
        for _ in range(int(get("confirmed_reports")))
    ]
    return score_engine.prepare(
        record["lat"], record["lng"], count, reports, weather_value(float(get("rain_mm"))),
        {"available": True, "delta": {0: 0.0, 1: 0.15, 2: 0.3}[int(get("news_incident_level"))]}, now=now,
    )


def features(row: dict, prefix: str = "") -> list:
    return risk_model.vector(draft(row, prefix)["features"])


def load_pairs():
    rows = list(csv.DictReader(open(os.path.join(DATA, "gb_pairwise_comparisons_2500.csv"), encoding="utf-8")))
    a = np.array([features(r, "a_") for r in rows])
    b = np.array([features(r, "b_") for r in rows])
    y = np.array([1.0 if r["more_dangerous"] == "A" else 0.0 for r in rows])
    return a, b, y, np.array([r["rater_id"] for r in rows]), rows


def hide(x: np.ndarray, rng) -> np.ndarray:
    x = x.copy()
    for names, share in HIDE.items():
        mask = rng.random(len(x)) < share
        for name in names:
            x[mask, risk_model.FEATURES.index(name)] = np.nan
    return x


def fit_booster(a, b, y, rng):
    """Pairwise boosting: the first n rows are the A sides, the next n the B sides."""
    n = len(y)
    data = lgb.Dataset(hide(np.vstack([a, b]), rng), label=np.zeros(2 * n),
                       feature_name=risk_model.FEATURES, free_raw_data=False)

    def objective(raw, _data):
        p = 1.0 / (1.0 + np.exp(-(raw[:n] - raw[n:])))
        grad = p - y
        hess = np.maximum(p * (1 - p), 1e-6)
        return np.concatenate([grad, -grad]), np.concatenate([hess, hess])

    return lgb.train({**PARAMS, "objective": objective, "seed": int(rng.integers(1_000_000))}, data, ROUNDS)


def fit_ensemble(a, b, y, raters, size=ENSEMBLE, seed=SEED):
    rng = np.random.default_rng(seed)
    names = np.unique(raters)
    boosters = []
    for _ in range(size):
        chosen = rng.choice(names, len(names), replace=True)  # bootstrap over people, not rows
        index = np.concatenate([np.flatnonzero(raters == r) for r in chosen])
        boosters.append(fit_booster(a[index], b[index], y[index], rng))
    return boosters


def raw_of(boosters, x):
    return np.mean([m.predict(x, raw_score=True) for m in boosters], axis=0)


# --- the models it is compared with --------------------------------------------
def formula_scores(x):
    """The plain formula: weighted mean of the seven factors."""
    w = np.array([score_engine.WEIGHTS[f] for f in risk_model.FACTORS])
    values = x[:, :7]
    have = ~np.isnan(values)
    return (np.nan_to_num(values) * w).sum(1) / (have * w).sum(1)


def fit_logistic(a, b, y, l2=1.0):
    """Bradley-Terry with linear weights: the classical baseline, coefficients kept non-negative."""
    d = np.nan_to_num(a) - np.nan_to_num(b)

    def loss(w):
        z = d @ w
        p = 1 / (1 + np.exp(-z))
        return np.sum(np.logaddexp(0, z) - y * z) + l2 * w @ w, d.T @ (p - y) + 2 * l2 * w

    return minimize(loss, np.zeros(d.shape[1]), jac=True, method="L-BFGS-B", bounds=[(0, None)] * d.shape[1]).x


def rules_scores(rows, prefix):
    """The engine's hand-set rules."""
    return np.array([draft(r, prefix)["rules"] for r in rows])


def cross_validate(a, b, y, raters, rows, folds=5):
    """Always tested on people the model has not seen."""
    rng = np.random.default_rng(SEED)
    names = rng.permutation(np.unique(raters))
    hits = {"plain weighted mean": [], "hand-set rules": [], "logistic (Bradley-Terry)": [], "gradient boosting": []}
    losses = {"logistic (Bradley-Terry)": [], "gradient boosting": []}
    ra, rb = rules_scores(rows, "a_"), rules_scores(rows, "b_")
    for k in range(folds):
        test = np.isin(raters, names[k::folds])
        train = ~test
        t = y[test] == 1
        hits["plain weighted mean"] += list((formula_scores(a[test]) > formula_scores(b[test])) == t)
        hits["hand-set rules"] += list((ra[test] > rb[test]) == t)
        w = fit_logistic(a[train], b[train], y[train])
        gaps = {"logistic (Bradley-Terry)": (np.nan_to_num(a[test]) - np.nan_to_num(b[test])) @ w}
        boosters = fit_ensemble(a[train], b[train], y[train], raters[train])
        gaps["gradient boosting"] = raw_of(boosters, a[test]) - raw_of(boosters, b[test])
        for name, gap in gaps.items():
            hits[name] += list((gap > 0) == t)
            losses[name] += list(np.logaddexp(0, gap) - y[test] * gap)
    return {name: {"accuracy": round(float(np.mean(h)), 3),
                   **({"log_loss": round(float(np.mean(losses[name])), 3)} if name in losses else {})}
            for name, h in hits.items()}


# --- placing the zones ---------------------------------------------------------
def fit_zone_cuts(raw, rating):
    """Ordinal logistic fit: P(rating > k) = sigmoid(slope * (raw - cut_k)). Returns the three cuts."""

    def loss(p):
        slope, first, step2, step3 = math.exp(p[0]), p[1], math.exp(p[2]), math.exp(p[3])
        cuts = np.array([first, first + step2, first + step2 + step3])
        above = 1 / (1 + np.exp(-slope * (raw[:, None] - cuts[None, :])))
        edges = np.hstack([np.ones((len(raw), 1)), above, np.zeros((len(raw), 1))])
        prob = edges[np.arange(len(raw)), rating - 1] - edges[np.arange(len(raw)), rating]
        return -np.sum(np.log(np.clip(prob, 1e-9, 1)))

    start = [0.0, float(np.median(raw)), 0.0, 0.0]
    best = minimize(loss, start, method="Nelder-Mead", options={"maxiter": 6000, "xatol": 1e-6, "fatol": 1e-8})
    slope, first, step2, step3 = math.exp(best.x[0]), best.x[1], math.exp(best.x[2]), math.exp(best.x[3])
    return [first, first + step2, first + step2 + step3]


def calibration(boosters, a, b):
    rows = list(csv.DictReader(open(os.path.join(DATA, "gb_zone_ratings_800.csv"), encoding="utf-8")))
    x = np.array([features(r) for r in rows])
    rating = np.array([int(r["rating"]) for r in rows])
    raw = raw_of(boosters, x)
    cuts = fit_zone_cuts(raw, rating)
    # the least and most dangerous situations the data can express end near 0 and 100
    seen = np.concatenate([raw, raw_of(boosters, a), raw_of(boosters, b)])
    low = min(float(seen.min()), cuts[0] - 1.0)
    high = max(float(seen.max()), cuts[2] + 1.0)
    knots = {"raw": [low, *map(float, cuts), high], "score": [5.0, *ZONE_SCORES, 95.0]}
    zones = np.digitize(np.interp(raw, knots["raw"], knots["score"]), ZONE_SCORES, right=True) + 1
    return knots, {"same_zone": round(float(np.mean(zones == rating)), 3),
                   "within_one_zone": round(float(np.mean(np.abs(zones - rating) <= 1)), 3)}


def crowd_reference(x, points=8):
    """Typical (crowd, isolation) pairs of the training situations, for when the crowd is not known."""
    pairs = x[:, risk_model.CROWD_COLUMNS]
    pairs = pairs[~np.isnan(pairs).any(axis=1)]
    pairs = pairs[np.lexsort((pairs[:, 0], pairs[:, 1]))]
    index = ((np.arange(points) + 0.5) * len(pairs) / points).astype(int)
    return pairs[index].round(4).tolist()


def monotonic_violations(boosters, x, rng, trials=4000):
    base = x[rng.integers(len(x), size=trials)].copy()
    worse = base.copy()
    for i in range(trials):
        j = rng.integers(len(risk_model.FEATURES))
        if not math.isnan(worse[i, j]):
            worse[i, j] += rng.random()
    return int(np.sum(raw_of(boosters, worse) < raw_of(boosters, base) - 1e-9))


def main():
    a, b, y, raters, rows = load_pairs()
    synthetic = {r["source_type"] for r in rows} == {"synthetic"}
    print(f"{len(y)} comparisons from {len(np.unique(raters))} raters ({'MOCK data' if synthetic else 'real answers'})")

    report = {"data": "synthetic" if synthetic else "real", "comparisons": len(y), "cross_validation": {}}
    report["cross_validation"] = cross_validate(a, b, y, raters, rows)
    for name, m in report["cross_validation"].items():
        print(f"  {name:26} accuracy {m['accuracy']:.1%}" + (f"   log loss {m['log_loss']}" if "log_loss" in m else ""))

    boosters = fit_ensemble(a, b, y, raters)
    knots, fit = calibration(boosters, a, b)
    violations = monotonic_violations(boosters, np.vstack([a, b]), np.random.default_rng(SEED))
    gain = np.mean([m.feature_importance("gain") for m in boosters], axis=0)
    report["zone_fit"] = fit
    report["monotonicity_violations"] = violations
    report["feature_importance"] = {f: round(float(g / gain.sum()), 3) for f, g in
                                    sorted(zip(risk_model.FEATURES, gain), key=lambda kv: -kv[1])}
    print(f"zone ratings: same zone {fit['same_zone']:.1%}, within one zone {fit['within_one_zone']:.1%}")
    print(f"monotonicity violations: {violations}")
    print("what the model relies on:", {k: v for k, v in list(report["feature_importance"].items())[:6]})

    os.makedirs(risk_model.MODEL_DIR, exist_ok=True)
    names = []
    for i, booster in enumerate(boosters):
        names.append(f"gbm_{i}.txt")
        booster.save_model(os.path.join(risk_model.MODEL_DIR, names[-1]))
    meta = {"features": risk_model.FEATURES, "boosters": names, "calibration": knots,
            "crowd_reference": crowd_reference(np.vstack([a, b])), "report": report}
    with open(os.path.join(risk_model.MODEL_DIR, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print("saved to", os.path.relpath(risk_model.MODEL_DIR, ROOT))


if __name__ == "__main__":
    main()
