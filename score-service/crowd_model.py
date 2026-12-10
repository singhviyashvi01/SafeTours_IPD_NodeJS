"""
What is a normal crowd here, at this hour of the week?

The backend reports how many app users are in each hex every 15 minutes. current() answers with:

  * MSTL (seasonal.py), when a hex has at least three weeks of mostly gap-free hourly history. CUSUM
    on the recent hours then also notices a crowd that keeps building up.
  * otherwise, and on festival days, the weekly median below, which copes with sparse history.

The median baseline for one hex and one hour-of-week (Mumbai time) is:

  expected = median over past weeks (robust to one odd day)  x  recent trend (medians, clipped)
  scale    = median absolute deviation, never below counting noise

Festival days are learned separately, so Ganesh visarjan does not become "normal".
A baseline exists only after MIN_WEEKS different weeks; before that there is no baseline at all.
"""

import logging
import math
import statistics
from datetime import datetime, timedelta, timezone

import seasonal
from calendar_service import day_type
from time_service import MUMBAI_TZ

HISTORY_WEEKS = 8
MIN_WEEKS = 3
FULL_CONFIDENCE_WEEKS = 6
TREND_LIMITS = (0.5, 2.0)
TREND_RECENT_WEEKS = 3  # the last three against everything before; needs twice that many weeks


REFIT_AFTER = timedelta(hours=24)  # the weekly pattern changes slowly
MAX_FITS_PER_CALL = 25  # a fit costs some CPU: a large map request spreads them over several calls

_profiles: dict = {}  # hex -> (fitted for which moment, Profile or None)


def reset_profiles() -> None:
    _profiles.clear()


def hour_of_week(moment: datetime) -> int:
    local = moment.astimezone(MUMBAI_TZ)
    return local.weekday() * 24 + local.hour


def is_festival(moment: datetime) -> bool:
    return day_type(moment.astimezone(MUMBAI_TZ).date()) == "festival"


def baseline(samples: list, now: datetime) -> dict | None:
    """
    `samples` = [(moment, count)] for one hex, zeros included. Only those in now's hour-of-week and
    within the history window are used. Returns {expected, scale, weeks, confidence} or None.
    """
    wanted, since, festival_now = hour_of_week(now), now - timedelta(weeks=HISTORY_WEEKS), is_festival(now)
    by_day = {}
    for moment, count in samples:
        if not since <= moment < now - timedelta(hours=1) or hour_of_week(moment) != wanted:
            continue
        by_day.setdefault(moment.astimezone(MUMBAI_TZ).date(), []).append(count)

    normal = {d: statistics.fmean(v) for d, v in by_day.items() if day_type(d) != "festival"}
    festive = {d: statistics.fmean(v) for d, v in by_day.items() if day_type(d) == "festival"}
    days = festive if festival_now and len(festive) >= MIN_WEEKS else normal
    if len(days) < MIN_WEEKS:
        return None

    ordered = [days[d] for d in sorted(days)]
    level = statistics.median(ordered)
    deviation = statistics.median(abs(v - level) for v in ordered)

    trend = 1.0
    if len(ordered) >= 2 * TREND_RECENT_WEEKS:
        older = statistics.median(ordered[:-TREND_RECENT_WEEKS])
        recent = statistics.median(ordered[-TREND_RECENT_WEEKS:])
        trend = min(TREND_LIMITS[1], max(TREND_LIMITS[0], (recent + 1) / (older + 1)))
    expected = level * trend

    confidence = min(1.0, len(days) / FULL_CONFIDENCE_WEEKS)
    if festival_now and days is normal:
        confidence *= 0.5  # a festival day judged by ordinary days
    return {
        "expected": round(expected, 2),
        "scale": round(max(1.4826 * deviation, math.sqrt(max(expected, 1.0))), 2),
        "weeks": len(days),
        "confidence": round(confidence, 2),
    }


def _profile(key, samples: list, now: datetime, budget: list):
    """The cached MSTL profile of a hex, fitting it when due and the call still has budget."""
    end = seasonal.floor_hour(min(now, datetime.now(timezone.utc)))
    cached = _profiles.get(key)
    if cached and abs(end - cached[0]) < REFIT_AFTER:
        return cached[1]
    if budget[0] <= 0:
        return cached[1] if cached else None
    budget[0] -= 1
    hours = HISTORY_WEEKS * seasonal.WEEK
    # the last day is left out, or a build-up in progress would be learned as normal
    upto = end - timedelta(hours=seasonal.CUSUM_HOURS)
    try:
        profile = seasonal.fit(seasonal.hourly_series(samples, upto, hours), upto - timedelta(hours=hours))
    except Exception:  # statsmodels missing or a fit that fails: the median method still works
        logging.getLogger("score-service").exception("MSTL fit failed")
        profile = None
    _profiles[key] = (end, profile)
    return profile


def current(key, samples: list, now: datetime, budget: list) -> dict | None:
    """
    The best available baseline for hex `key`: {expected, scale, weeks, confidence, method, building}.
    `budget` is a one-element list with the number of fits this call may still do.
    """
    profile = None if is_festival(now) else _profile(key, samples, now, budget)
    if profile is None:
        found = baseline(samples, now)
        return {**found, "method": "median", "building": False} if found else None
    expected, scale = profile.expected(now)
    recent = seasonal.hourly_series(samples, now, seasonal.CUSUM_HOURS)
    return {
        "expected": round(expected, 2),
        "scale": round(scale, 2),
        "weeks": int(profile.weeks),
        "confidence": round(min(1.0, profile.weeks / FULL_CONFIDENCE_WEEKS), 2),
        "method": "mstl",
        "building": seasonal.building_up(profile, recent, now),
    }
