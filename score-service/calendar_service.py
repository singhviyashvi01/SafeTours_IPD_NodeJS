"""
Festival and holiday dates, read from an online calendar instead of a hand-edited date list.

Dates come from Google's public "Holidays in India" calendar. What is written here are RULES keyed by
festival name (how many days around the calendar date, and the multiplier), so nothing needs editing
when a new year starts.

Sources, newest first: .calendar_cache.json (downloaded, refreshed weekly in the background), then
calendar_snapshot.json (committed, used when the service has never been online).

The two rule sets keep the values and window lengths of the old tables:
  DAY_TYPE_RULES    replaces MUMBAI_FESTIVALS in time_service.py
  MULTIPLIER_RULES  replaces festival_table.py (applied to crowd and community scores only)
"""

import json
import logging
import os
import re
import threading
import time
from datetime import date, timedelta

import requests

ICS_URL = (
    "https://calendar.google.com/calendar/ical/"
    "en.indian%23holiday%40group.v.calendar.google.com/public/basic.ics"
)
_HERE = os.path.dirname(os.path.abspath(__file__))
SNAPSHOT_FILE = os.path.join(_HERE, "calendar_snapshot.json")
CACHE_FILE = os.path.join(_HERE, ".calendar_cache.json")
REFRESH_AFTER_SECONDS = 7 * 24 * 3600
RETRY_SECONDS = 3600

# calendar event title -> festival key
ANCHORS = {
    "republic_day": r"^Republic Day$",
    "shivratri": r"^Maha Shiva?ratri",
    "holi": r"^Holi$",
    "ambedkar_jayanti": r"Ambedkar Jayanti$",
    "good_friday": r"^Good Friday$",
    "independence_day": r"^Independence Day$",
    "ganesh_chaturthi": r"^Ganesh Chaturthi",
    "gandhi_jayanti": r"Gandhi Jayanti$",
    "navratri": r"^First Day of Sharad Navratri",
    "dussehra": r"^Dussehra$",
    "diwali": r"^Diwali",
    "christmas": r"^Christmas$",
}
# same date every year, so no calendar is needed
FIXED = {"maharashtra_day": (5, 1), "new_years_eve": (12, 31)}

# key: (day type, first day offset, last day offset)
DAY_TYPE_RULES = {
    "republic_day": ("holiday", 0, 0),
    "shivratri": ("festival", 0, 0),
    "holi": ("festival", 0, 0),
    "ambedkar_jayanti": ("holiday", 0, 0),
    "good_friday": ("holiday", 0, 0),
    "maharashtra_day": ("holiday", 0, 0),
    "independence_day": ("holiday", 0, 0),
    "ganesh_chaturthi": ("festival", 0, 9),
    "gandhi_jayanti": ("holiday", 0, 0),
    "navratri": ("festival", 0, 8),
    "dussehra": ("festival", 0, 0),
    "diwali": ("festival", -2, 2),
    "christmas": ("holiday", 0, 0),
    "new_years_eve": ("festival", 0, 0),
}

# key: (multiplier, first day offset, last day offset)
MULTIPLIER_RULES = {
    "ganesh_chaturthi": (1.3, 0, 6),
    "navratri": (1.2, 0, 9),
    "diwali": (1.25, 0, 4),
    "new_years_eve": (1.15, 0, 0),
}

log = logging.getLogger("score-service")


def parse_ics(text: str) -> list:
    """Returns sorted [iso_date, festival_key] pairs for the events named in ANCHORS."""
    text = text.replace("\r\n", "\n").replace("\n ", "")  # unfold long lines
    found = set()
    for block in text.split("BEGIN:VEVENT")[1:]:
        day = re.search(r"^DTSTART;VALUE=DATE:(\d{4})(\d{2})(\d{2})", block, re.M)
        title = re.search(r"^SUMMARY:(.*)$", block, re.M)
        if not day or not title:
            continue
        for key, pattern in ANCHORS.items():
            if re.search(pattern, title.group(1).strip()):
                found.add(("-".join(day.groups()), key))
    return sorted([list(pair) for pair in found])


def _read(path: str):
    try:
        with open(path, "r", encoding="utf-8") as f:
            events = json.load(f)["events"]
        return {(date.fromisoformat(d), key) for d, key in events} or None
    except (OSError, ValueError, KeyError, TypeError):
        return None


_events = None
_lock = threading.Lock()
_last_attempt = 0.0


def _anchors() -> set:
    global _events
    with _lock:
        if _events is None:
            _events = (_read(SNAPSHOT_FILE) or set()) | (_read(CACHE_FILE) or set())
        return _events


def refresh() -> bool:
    """Downloads the calendar. Returns False (and keeps the current dates) on any failure."""
    global _events
    try:
        response = requests.get(ICS_URL, timeout=20)
        response.raise_for_status()
        events = parse_ics(response.text)
        if len(events) < 10:  # an error page or an empty feed must not wipe good data
            return False
        with open(CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump({"events": events}, f)
    except (requests.exceptions.RequestException, OSError) as e:
        log.warning("calendar refresh failed: %s", type(e).__name__)
        return False
    with _lock:
        _events = None
    return True


def refresh_if_old() -> None:
    """Starts a background download when the cached calendar is old. Never blocks the caller."""
    global _last_attempt
    try:
        age = time.time() - os.path.getmtime(CACHE_FILE)
    except OSError:
        age = None
    if age is not None and age < REFRESH_AFTER_SECONDS:
        return
    if time.time() - _last_attempt < RETRY_SECONDS:
        return
    _last_attempt = time.time()
    threading.Thread(target=refresh, daemon=True).start()


def _matches(on_date: date, key: str, first: int, last: int) -> bool:
    if key in FIXED:
        month, day = FIXED[key]
        anchors = [date(year, month, day) for year in (on_date.year - 1, on_date.year, on_date.year + 1)]
    else:
        anchors = [d for d, k in _anchors() if k == key]
    return any(a + timedelta(days=first) <= on_date <= a + timedelta(days=last) for a in anchors)


def day_type(on_date: date) -> str:
    """'festival', 'holiday' or 'weekday'. A festival wins over a holiday on the same date."""
    types = {kind for key, (kind, first, last) in DAY_TYPE_RULES.items() if _matches(on_date, key, first, last)}
    return "festival" if "festival" in types else "holiday" if "holiday" in types else "weekday"


def festival_multiplier(on_date: date) -> float:
    """Returns 1.0 (no adjustment) if on_date isn't in any festival window."""
    return max(
        [m for key, (m, first, last) in MULTIPLIER_RULES.items() if _matches(on_date, key, first, last)],
        default=1.0,
    )
