"""
time_service.py

Ported from old time_layer.py. Bug fix applied: score_engine passes a
UTC-aware `now` (or naive, treated as UTC) — the old code read hour/weekday
straight off whatever tz it was given, which silently shifted every bucket
by 5.5 hours and misclassified weekday/weekend near midnight IST. Now we
always convert to Asia/Kolkata before bucketing.

Holiday and festival dates come from calendar_service.py (an online calendar), not from a list here.

Returns 0-100 (old layer was 0.0-1.0 — scaled to match the new engine's
0-100 breakdown fields).
"""

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from calendar_service import day_type as calendar_day_type

MUMBAI_TZ = ZoneInfo("Asia/Kolkata")

# (start_hour, end_hour, score) — 24hr format, end exclusive
TIME_BUCKETS = [
    (5, 9, 0.2),
    (9, 13, 0.2),
    (13, 17, 0.3),
    (17, 20, 0.4),
    (20, 23, 0.6),
    (23, 24, 0.8),
    (0, 2, 0.9),
    (2, 5, 0.7),
]

DAY_MODIFIERS = {
    "weekday": 0.0,
    "weekend": 0.1,
    "holiday": 0.15,
    "festival": 0.2,
}

def time_score(now: datetime | None = None) -> float:
    if now is None:
        now = datetime.now(MUMBAI_TZ)
    else:
        if now.tzinfo is None:
            now = now.replace(tzinfo=timezone.utc)
        now = now.astimezone(MUMBAI_TZ)  # the bug fix — always convert, never assume

    hour = now.hour
    weekday = now.weekday()

    bucket_score = 0.3
    for start, end, score in TIME_BUCKETS:
        if start <= hour < end:
            bucket_score = score
            break

    day_type = calendar_day_type(now.date())
    if day_type == "weekday" and weekday >= 5:
        day_type = "weekend"

    final = min(1.0, bucket_score + DAY_MODIFIERS[day_type])
    return round(final * 100, 2)
