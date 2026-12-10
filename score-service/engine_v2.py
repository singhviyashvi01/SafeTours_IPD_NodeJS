"""
Risk engine v2. Pure functions: no database, no network.

Four layers:
  1. Factor models      each factor gives a value 0-1, a confidence 0-1 (missing data is left out).
  2. Chronic risk       confidence-weighted mean of saturating factor curves, using the SAME team
                        weights as v1, plus interaction terms, on a log-odds scale.
  3. Acute override     verified severe events combine by noisy-OR, so a good area cannot average
                        them away.
  4. Uncertainty        confidence, reasons, and a slightly cautious `alert_score` for alerts.

Monotonic by construction: every curve is increasing and every coefficient is positive, so more
danger can never lower the score.

The coefficients below are an expert prior, calibrated against the scenarios in scenarios.py, not
learned from outcomes. Phase 9 learns them from the feature log.
"""

import math
from datetime import datetime, timezone
from functools import lru_cache

import h3

from calendar_service import day_type
from hex_data import HEX_LOOKUP, H3_RESOLUTION
from new_scores import CROWD_HIGH, MIN_VERIFIED_REPORTS, community_report_score, crowd_score
from news_service import normalize_news_delta
from score_engine import WEIGHTS, FACTOR_LABELS, classify_zone, crime_score, infra_score
from time_service import MUMBAI_TZ, time_score

# --- layer 2: chronic risk ----------------------------------------------------
LOG_ODDS_BASE = -2.7  # score of a place with no danger signal at all is about 6
LOG_ODDS_SLOPE = 5.2
# curve steepness per factor: higher = the first part of the signal matters more
CURVE = {"crime": 0.5, "time": 0.5, "community_reports": 2.0, "crowd": 1.0, "infra": 1.0, "weather": 0.5, "news": 2.0}
INTERACTIONS = {
    "night_isolated": (0.6, "Late at night with few people around"),
    "night_far_police": (0.25, "Late at night and far from a police station"),
    "rain_far_hospital": (0.5, "Bad weather and far from a hospital"),
    "festival_crowding": (0.5, "Festival crowding"),
    "solo_night": (0.2, "Travelling alone at night"),
}
NEIGHBOUR_BLEND = 0.3  # share of the surrounding hexes in the static factors, to avoid hard colour jumps

# --- layer 3: acute events ----------------------------------------------------
ACUTE_MIN_SEVERITY = 4
ACUTE_STRENGTH = {4: 0.5, 5: 0.6}  # for a fresh event with MIN_VERIFIED_REPORTS witnesses
ACUTE_HALF_LIFE_HOURS = 3.0
ACUTE_WINDOW_HOURS = 24.0
UNCONFIRMED_NEWS_STRENGTH = 0.3
SEVERE_WEATHER_FROM = 85.0
SEVERE_WEATHER_STRENGTH = 0.2
CRUSH_STRENGTH = 0.3  # reached at twice CROWD_HIGH

# --- layer 4 ------------------------------------------------------------------
CAUTION_POINTS = 10.0  # alert_score = score + this x (1 - confidence)
STALE_CONFIDENCE = 0.5


def _clip(value: float) -> float:
    return max(0.0, min(1.0, value))


def curve(value: float, steepness: float) -> float:
    """Increasing, saturating, 0 -> 0 and 1 -> 1."""
    return (1 - math.exp(-steepness * value)) / (1 - math.exp(-steepness))


def _sigmoid(z: float) -> float:
    return 1 / (1 + math.exp(-z))


def night_intensity(now: datetime) -> float:
    hour = now.astimezone(MUMBAI_TZ).hour
    if hour >= 23 or hour < 5:
        return 1.0
    if hour >= 21:
        return 0.6
    if hour == 5:
        return 0.3
    return 0.0


@lru_cache(maxsize=None)  # the hex data is loaded once and never changes
def static_factors(hex_id: str) -> tuple:
    """(crime, infra) of a hex, each blended with the six surrounding hexes."""
    own = HEX_LOOKUP[hex_id]
    around = [HEX_LOOKUP[c] for c in h3.grid_disk(hex_id, 1) if c != hex_id and c in HEX_LOOKUP]
    out = []
    for fn in (crime_score, infra_score):
        value = fn(own["lat"], own["lng"])
        others = [v for v in (fn(o["lat"], o["lng"]) for o in around) if v is not None]
        if value is not None and others:
            value = round((1 - NEIGHBOUR_BLEND) * value + NEIGHBOUR_BLEND * sum(others) / len(others), 2)
        out.append(value)
    return tuple(out)


def crowd_factor(count: int | None, baseline: dict | None, activity: float | None, now: datetime):
    """
    (value 0-100, confidence, reason) or None when nothing is known.
      with a learned baseline: how unusual the crowd is for this place and hour, or a crush
      without one:             the team's 3 / 40 / 70 curve on the live count
      without a count:         a weak guess from how busy the places around usually are
    """
    if count is not None and baseline is not None:
        z = (count - baseline["expected"]) / baseline["scale"]
        surprise = 1 - math.exp(-max(0.0, abs(z) - 2.0) / 2.0)
        crush = _clip((count - CROWD_HIGH) / CROWD_HIGH)
        value = max(0.1, surprise, crush)
        reason = None
        if crush >= surprise and crush > 0.1:
            reason = "Dangerously crowded"
        elif surprise > 0.3:
            reason = "Unusually empty for this time" if z < 0 else "Unusually crowded for this time"
        return round(value * 100, 2), baseline["confidence"], reason
    if count is not None:
        return crowd_score(count, on_date=now), 0.6, None
    if activity is not None:
        # quiet streets add some isolation risk, the very busiest ones some pickpocketing risk
        value = 0.1 + 0.3 * (1 - activity) + max(0.0, activity - 0.8)
        return round(_clip(value) * 100, 2), 0.35, None
    return None


def isolation(count: int | None, activity: float | None):
    """(0-1, confidence): how likely it is that nobody is around to help."""
    if count is not None:
        return _clip(1 - count / 10.0), 0.6
    if activity is not None:
        # "no station or market nearby" is weak evidence that a street is deserted
        return _clip(1 - activity / 0.6), 0.3
    return None, 0.0


def acute_events(reports: list, news_status: dict, weather_val: float | None, now: datetime,
                 crowd_count: int | None = None) -> list:
    """[(strength 0-1, reason)] for verified severe events and dangerous density at this place."""
    incidents = {}
    for r in reports:
        if not r.verified or r.severity < ACUTE_MIN_SEVERITY:
            continue
        ts = r.timestamp if r.timestamp.tzinfo else r.timestamp.replace(tzinfo=timezone.utc)
        entry = incidents.setdefault(r.id or (r.category, ts), {"witnesses": 0, "report": r, "at": ts})
        entry["witnesses"] += 1  # the backend sends one copy per independent witness

    events = []
    for entry in incidents.values():
        age = max(0.0, (now - entry["at"]).total_seconds() / 3600.0)
        if age >= ACUTE_WINDOW_HOURS:
            continue
        strength = (
            ACUTE_STRENGTH[entry["report"].severity]
            * min(1.0, entry["witnesses"] / MIN_VERIFIED_REPORTS)
            * 0.5 ** (age / ACUTE_HALF_LIFE_HOURS)
        )
        if strength >= 0.05:
            what = (entry["report"].category or "Severe incident").lower()
            events.append((strength, f"Confirmed report of {what} here"))

    if news_status.get("unconfirmed_critical"):
        events.append((UNCONFIRMED_NEWS_STRENGTH, news_status.get("reason") or "Unconfirmed serious event nearby"))
    if weather_val is not None and weather_val >= SEVERE_WEATHER_FROM:
        events.append((SEVERE_WEATHER_STRENGTH, "Severe weather"))
    if crowd_count is not None and crowd_count > CROWD_HIGH:
        events.append((CRUSH_STRENGTH * _clip((crowd_count - CROWD_HIGH) / CROWD_HIGH), "Dangerously crowded"))
    return events


def compute(
    lat: float,
    lng: float,
    crowd_count: int | None,
    community_reports: list,
    weather_val: float | None,
    news_status: dict,
    now: datetime | None = None,
    stale: tuple = (),
    solo: bool = False,
    activity: float | None = None,
    baseline: dict | None = None,
) -> dict:
    """Same result keys as score_engine.compute_score, plus alert_score, highlights and features."""
    now = now or datetime.now(timezone.utc)
    record = HEX_LOOKUP.get(h3.latlng_to_cell(lat, lng, H3_RESOLUTION))
    crowd = crowd_factor(crowd_count, baseline, activity, now)
    news_ok = news_status.get("available", True)
    crime, infra = static_factors(record["hex_id"]) if record else (None, None)

    # layer 1
    breakdown = {
        "crime": crime,
        "time": time_score(now),
        "community_reports": community_report_score(community_reports, now=now),
        "crowd": None if crowd is None else crowd[0],
        "infra": infra,
        "weather": weather_val,
        "news": normalize_news_delta(news_status.get("delta", 0.0)) if news_ok else None,
    }
    confidences = {f: 1.0 for f, v in breakdown.items() if v is not None}
    if crowd is not None:
        confidences["crowd"] = crowd[1]
    for f in stale:
        if f in confidences:
            confidences[f] *= STALE_CONFIDENCE
    confidence = round(sum(WEIGHTS[f] * c for f, c in confidences.items()), 2)

    result = {
        "breakdown": breakdown,
        "fallback": record is None,
        "confidence": confidence,
        "unavailable": [f for f in WEIGHTS if breakdown[f] is None],
        "stale": [f for f in WEIGHTS if f in stale and breakdown[f] is not None],
    }
    if breakdown["crime"] is None:
        return {**result, "score": None, "zone": "UNKNOWN", "alert_score": None,
                "reasons": [], "highlights": [], "top_factor": None, "features": None}

    # layer 2
    parts = {f: WEIGHTS[f] * c * curve(breakdown[f] / 100.0, CURVE[f]) for f, c in confidences.items()}
    covered = sum(WEIGHTS[f] * c for f, c in confidences.items())
    mean = sum(parts.values()) / covered

    night = night_intensity(now)
    alone, alone_confidence = isolation(crowd_count, activity)
    far_police = _clip((record["police_dist_m"] - 1000) / 4000.0) if record else 0.0
    far_hospital = _clip((record["hospital_dist_m"] - 1000) / 4000.0) if record else 0.0
    bad_weather = _clip(((weather_val or 0.0) - 30.0) / 50.0)
    festival = day_type(now.astimezone(MUMBAI_TZ).date()) == "festival"
    surge = _clip((breakdown["crowd"] - 20.0) / 60.0) if festival and breakdown["crowd"] is not None else 0.0
    terms = {
        "night_isolated": night * (alone or 0.0) * alone_confidence / 0.6,
        "night_far_police": night * far_police,
        "rain_far_hospital": bad_weather * far_hospital,
        "festival_crowding": surge,
        "solo_night": night if solo else 0.0,
    }
    extra = {name: INTERACTIONS[name][0] * min(1.0, value) for name, value in terms.items()}
    chronic = _sigmoid(LOG_ODDS_BASE + LOG_ODDS_SLOPE * mean + sum(extra.values()))

    # layer 3
    events = acute_events(community_reports, news_status, weather_val, now, crowd_count)
    safe = 1.0 - chronic
    for strength, _reason in events:
        safe *= 1.0 - strength
    score = round(100.0 * (1.0 - safe), 2)

    # layer 4
    highlights = [reason for _s, reason in sorted(events, reverse=True)]
    highlights += [INTERACTIONS[n][1] for n, v in sorted(extra.items(), key=lambda kv: -kv[1]) if v >= 0.15]
    if crowd is not None and crowd[2] and crowd[2] not in highlights:
        highlights.append(crowd[2])
    top = sorted((f for f in parts if breakdown[f] > 0), key=lambda f: -parts[f])[:3]

    return {
        **result,
        "score": score,
        "zone": classify_zone(score),
        "alert_score": round(min(100.0, score + CAUTION_POINTS * (1.0 - confidence)), 2),
        "reasons": [*highlights, *(f"{FACTOR_LABELS[f]} ({round(breakdown[f])}/100)" for f in top)],
        "highlights": highlights,
        "top_factor": top[0] if top else None,
        "features": {
            **{f: breakdown[f] for f in WEIGHTS},
            "night": night, "isolation": alone, "far_police": round(far_police, 3),
            "far_hospital": round(far_hospital, 3), "festival": int(festival), "solo": int(solo),
            "acute": round(1 - math.prod(1 - s for s, _r in events), 3),
        },
    }
