"""
What is a normal crowd here, at this hour of the week?

The backend reports how many app users are in each hex every 15 minutes. For one hex and one
hour-of-week (Mumbai time) the baseline is:

  expected = median over past weeks (robust to one odd day)  x  recent trend (medians, clipped)
  scale    = median absolute deviation, never below counting noise

Festival days are learned separately, so Ganesh visarjan does not become "normal".
A baseline exists only after MIN_WEEKS different weeks; before that there is no baseline at all.

This replaces the STL/MSTL decomposition named in the plan for now: STL needs a gap-free series over
many weeks, which an app with few users does not produce.
"""

import math
import statistics
from datetime import datetime, timedelta

from calendar_service import day_type
from time_service import MUMBAI_TZ

HISTORY_WEEKS = 8
MIN_WEEKS = 3
FULL_CONFIDENCE_WEEKS = 6
TREND_LIMITS = (0.5, 2.0)
TREND_RECENT_WEEKS = 3  # the last three against everything before; needs twice that many weeks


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
