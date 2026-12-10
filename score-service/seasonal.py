"""
MSTL: split an hourly crowd series into trend + daily pattern + weekly pattern + remainder, and use
the first three as "what is normal at this hour". CUSUM then watches the remainder for a crowd that
keeps being slightly above normal.

Counts are decomposed on a square-root scale, which keeps the noise of small and large crowds
comparable (counting noise grows with the square root of the count).

MSTL needs a series without holes, so missing hours are filled with the usual value of that hour of
the week. A series with too many holes is refused: the caller then uses the simpler median method.
"""

import math
import statistics
from datetime import datetime, timedelta

import numpy as np

from time_service import MUMBAI_TZ

DAY, WEEK = 24, 168
MIN_HOURS = 3 * WEEK
MIN_COVERAGE = 0.6  # share of hours that were really observed
LEVEL_HOURS = WEEK  # the current level is the typical trend of the last week
PATTERN_WEEKS = 4  # recent weeks that define the pattern
ERROR_HOURS = 6 * WEEK  # recent hours used to measure how far reality strays from the pattern

# LOESS is computed every few points and interpolated, with few robustness passes: about 80 times faster
# than the defaults with nearly the same result, so a hex can be fitted while the service runs.
STL_SETTINGS = {"robust": True, "seasonal_jump": 2, "trend_jump": 12, "low_pass_jump": 12,
                "inner_iter": 1, "outer_iter": 3}

CUSUM_SLACK = 1.0  # per hour, in standard deviations: smaller excesses are ignored
CUSUM_ALARM = 8.0
CUSUM_CLIP = 3.0  # one extreme hour alone can never raise the alarm
CUSUM_HOURS = 24


def hour_index(moment: datetime) -> int:
    local = moment.astimezone(MUMBAI_TZ)
    return local.weekday() * DAY + local.hour


def floor_hour(moment: datetime) -> datetime:
    """Start of the Mumbai hour. Cutting on the UTC clock would split every hour in half (UTC+5:30)."""
    return moment.astimezone(MUMBAI_TZ).replace(minute=0, second=0, microsecond=0)


def hourly_series(samples: list, end: datetime, hours: int) -> np.ndarray:
    """[(moment, count)] -> one value per hour in the `hours` before `end`; NaN where nothing was seen."""
    start = floor_hour(end) - timedelta(hours=hours)
    total, seen = np.zeros(hours), np.zeros(hours)
    for moment, count in samples:
        i = int((moment - start).total_seconds() // 3600)
        if 0 <= i < hours:
            total[i] += count
            seen[i] += 1
    return np.where(seen > 0, total / np.maximum(seen, 1), np.nan)


class Profile:
    """The fitted pattern. expected() is cheap; only fit() is not."""

    def __init__(self, level: float, pattern: np.ndarray, spread: np.ndarray, weeks: float, coverage: float):
        self.level, self.pattern, self.spread = level, pattern, spread  # both arrays per hour of the week
        self.weeks, self.coverage = weeks, coverage

    def expected(self, moment: datetime) -> tuple[float, float]:
        """(normal count, its standard deviation) for the hour of `moment`."""
        h = hour_index(moment)
        root = max(0.0, self.level + self.pattern[h])
        value = root * root
        # back from the square-root scale; never tighter than counting noise
        return value, max(2 * max(root, 0.5) * self.spread[h], math.sqrt(max(value, 1.0)))


def _mad(values: np.ndarray) -> float:
    return 1.4826 * float(np.median(np.abs(values - np.median(values))))


def fit(series: np.ndarray, first: datetime) -> Profile | None:
    """`series` is hourly, starting at the hour `first`. None when there is too little of it."""
    from statsmodels.tsa.seasonal import MSTL

    present = ~np.isnan(series)
    if present.any():  # the history starts at the first observation
        offset = int(np.argmax(present))
        series, present, first = series[offset:], present[offset:], first + timedelta(hours=offset)
    n = len(series)
    if n < MIN_HOURS or present.mean() < MIN_COVERAGE:
        return None

    hours = (hour_index(first) + np.arange(n)) % WEEK
    root = np.sqrt(series)
    fallback = np.nanmedian(root)
    usual = np.array([np.median(root[present & (hours == h)]) if (present & (hours == h)).any() else fallback
                      for h in range(WEEK)])
    filled = np.where(present, root, usual[hours])

    parts = MSTL(filled, periods=(DAY, WEEK), stl_kwargs=dict(STL_SETTINGS)).fit()
    seasonal = np.asarray(parts.seasonal).sum(axis=1)  # daily and weekly pattern together
    level = float(np.median(np.asarray(parts.trend)[-LEVEL_HOURS:]))
    pattern = np.array([np.median(seasonal[hours == h][-PATTERN_WEEKS:]) for h in range(WEEK)])

    # How wrong the forecast form (level + pattern) is. MSTL's own remainder would be far too optimistic,
    # because it was fitted to those very points. Measured per hour of the day: rush hours vary more.
    recent = slice(max(0, n - ERROR_HOURS), n)
    errors = (root - level - pattern[hours])[recent][present[recent]]
    error_hour = (hours % DAY)[recent][present[recent]]
    overall = _mad(errors)
    by_hour = np.array([_mad(errors[error_hour == h]) if (error_hour == h).sum() >= 10 else overall
                        for h in range(DAY)])
    spread = np.maximum(by_hour, 0.5 * overall)[np.arange(WEEK) % DAY]
    return Profile(level, pattern, spread, present.sum() / WEEK, float(present.mean()))


def cusum(z_scores: list) -> float:
    """One-sided (upward) cumulative sum over consecutive hours, oldest first."""
    total = 0.0
    for z in z_scores:
        total = max(0.0, total + min(z, CUSUM_CLIP) - CUSUM_SLACK)
    return total


def building_up(profile: Profile, series: np.ndarray, end: datetime) -> bool:
    """Has the crowd stayed above normal over the last hours? `series` ends at `end`."""
    start = floor_hour(end) - timedelta(hours=len(series))
    z = []
    for i in range(max(0, len(series) - CUSUM_HOURS), len(series)):
        if not math.isnan(series[i]):
            expected, scale = profile.expected(start + timedelta(hours=i))
            z.append((series[i] - expected) / scale)
    return bool(z and cusum(z) > CUSUM_ALARM and statistics.fmean(z[-3:]) > 0)
