"""
news_service.py

Two mechanisms, as before:

  - CRITICAL events -> hard cap (score 100 / RED). Handled by main.py, not one of the 7 factors.
  - everything else -> a delta (0.0-0.3), which IS the 7% "news" factor.

What changed in Phase 1:
  - Sources: Mumbai publishers' RSS feeds (real time, no key) plus NewsAPI. NewsAPI's free plan is
    about 24 h behind, which is older than every TTL here, so alone it never produced an event.
  - Matching: whole phrases (news_rules.py) instead of substrings.
  - A hard cap needs CRITICAL_MIN_SOURCES different publishers, and applies only within
    CRITICAL_RADIUS_M of the reported place. Cyclone, tsunami and earthquake stay city-wide.
  - Feeds are cached. If every source fails the result says so instead of looking calm.

Phase 4: a language model may remove a keyword match that is not a current event (nlp/). It never adds
one, and the publisher and distance rules are unchanged.

Blocking network calls: main.py runs get_news_status() via asyncio.to_thread().
"""

import html
import math
import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime

import requests

import news_rules
from cache import FeedCache
from gazetteer import find_places
from nlp import service as nlp_service

NEWS_URL = "https://newsapi.org/v2/everything"
NEWS_API_KEY = os.environ.get("NEWS_API_KEY")
RSS_FEEDS = [
    ("Times of India", "https://timesofindia.indiatimes.com/rssfeeds/-2128838597.cms"),
    ("Hindustan Times", "https://www.hindustantimes.com/feeds/rss/cities/mumbai-news/rssfeed.xml"),
    ("Indian Express", "https://indianexpress.com/section/cities/mumbai/feed/"),
    ("Free Press Journal", "https://www.freepressjournal.in/stories.rss?section=mumbai"),
]

CRITICAL_KEYWORDS = [
    "riot", "flood", "landslide", "stampede", "explosion",
    "terrorist", "bomb", "shooting", "cyclone", "tsunami", "earthquake",
]
NON_CRITICAL_KEYWORDS = [
    "protest", "fire", "accident", "traffic block",
    "waterlogging", "strike", "road closed",
]
EVENT_TTL_HOURS = {"critical": 12, "non_critical": 6}

CITY_WIDE_KEYWORDS = {"cyclone", "tsunami", "earthquake"}
CRITICAL_MIN_SOURCES = 2
CRITICAL_RADIUS_M = 1500
# publishers word the same attack differently, so these corroborate each other
_SAME_EVENT = {"bomb": "blast", "explosion": "blast", "terrorist": "blast"}

NEWS_CACHE_SECONDS = 15 * 60  # 96 NewsAPI calls a day, under the free limit of 100
NEWS_MAX_STALE_SECONDS = 60 * 60

_cache = FeedCache("news", NEWS_CACHE_SECONDS, NEWS_MAX_STALE_SECONDS)


def _clean(raw: str) -> str:
    raw = re.sub(r"<!\[CDATA\[(.*?)\]\]>", r"\1", raw, flags=re.S)
    text = html.unescape(re.sub(r"<[^>]*>", " ", raw))
    return " ".join(re.sub(r"<[^>]*>", " ", text).split())


def _parse_date(raw: str):
    """RSS dates (Times of India uses ISO 8601, the others RFC 2822), as UTC. None if unreadable."""
    for parse in (parsedate_to_datetime, datetime.fromisoformat):
        try:
            moment = parse(raw)
            return moment.replace(tzinfo=moment.tzinfo or timezone.utc).astimezone(timezone.utc)
        except (TypeError, ValueError, IndexError):
            continue
    return None


def parse_rss(xml: str, source: str) -> list:
    """Regex parsing on purpose: the XML comes from outside, and only three fields are needed."""
    articles = []
    for item in re.findall(r"<item[\s>].*?</item>", xml, flags=re.S | re.I):
        def field(tag):
            found = re.search(rf"<{tag}[^>]*>(.*?)</{tag}>", item, flags=re.S | re.I)
            return _clean(found.group(1)) if found else ""

        title = field("title")
        if not title:
            continue
        articles.append({
            "title": title, "text": f"{title}. {field('description')}", "source": source,
            "published": _parse_date(field("pubDate")),
        })
    return articles


def _fetch_rss(source: str, url: str) -> list:
    response = requests.get(url, headers={"User-Agent": "SafeTours/1.0 (safety app; news reader)"}, timeout=6)
    response.raise_for_status()
    return parse_rss(response.text, source)


def _fetch_newsapi() -> list:
    since = (datetime.now(timezone.utc) - timedelta(hours=max(EVENT_TTL_HOURS.values()))).strftime("%Y-%m-%dT%H:%M:%SZ")
    query = "Mumbai AND (" + " OR ".join(CRITICAL_KEYWORDS + NON_CRITICAL_KEYWORDS) + ")"
    response = requests.get(
        NEWS_URL,
        params={"q": query, "from": since, "sortBy": "publishedAt", "language": "en", "apiKey": NEWS_API_KEY},
        timeout=6,
    )
    response.raise_for_status()
    articles = []
    for a in response.json().get("articles", []):
        try:
            published = datetime.strptime(a.get("publishedAt"), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        except (TypeError, ValueError):
            published = None
        articles.append({
            "title": a.get("title") or "",
            "text": " ".join(a.get(k) or "" for k in ("title", "description", "content")),
            "source": (a.get("source") or {}).get("name") or "NewsAPI",
            "published": published,
        })
    return articles


def fetch_events() -> list:
    """Reads every source and keeps the articles that report an event. Raises if all sources fail."""
    loaders = [lambda s=s, u=u: _fetch_rss(s, u) for s, u in RSS_FEEDS]
    if NEWS_API_KEY:
        loaders.append(_fetch_newsapi)

    def attempt(load):
        try:
            return load()
        except (requests.exceptions.RequestException, ValueError, AttributeError):
            return None

    # side by side, so a slow publisher costs one timeout, not one per source
    with ThreadPoolExecutor(max_workers=len(loaders)) as pool:
        answers = [a for a in pool.map(attempt, loaders) if a is not None]
    articles, answered = [a for answer in answers for a in answer], len(answers)
    if not answered:
        raise RuntimeError("no news source answered")
    return extract_events(articles)


def extract_events(articles: list) -> list:
    events, seen_titles = [], set()
    for article in articles:
        title, text = article["title"], article["text"]
        places = find_places(text)[:2]
        if "mumbai" not in text.lower() and not places:
            continue
        # identical headlines are one wire story, not independent confirmation
        key = " ".join(title.lower().split())
        if key in seen_titles:
            continue
        seen_titles.add(key)
        keywords = news_rules.matched_keywords(title, text)
        if not keywords:
            continue
        critical = [k for k in keywords if k in CRITICAL_KEYWORDS]
        keyword = (critical or keywords)[0]
        if keyword in CITY_WIDE_KEYWORDS and "mumbai" not in title.lower():
            continue  # "Mumbai charity helps after earthquake abroad" is not a Mumbai earthquake
        published = article["published"]
        events.append({
            "keyword": keyword,
            "critical": keyword in CRITICAL_KEYWORDS,
            "title": title,
            "text": text,
            "source": article["source"],
            "published": published,
            "places": [{"name": n, "lat": lat, "lng": lng} for n, lat, lng in places],
        })
    return events


def _distance_m(lat1, lng1, lat2, lng2) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lng2 - lng1) / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(a))


def _publisher(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", re.sub(r"^the\s+", "", (name or "").lower()))


def evaluate(events: list, lat: float | None, lng: float | None, now: datetime) -> dict:
    """Pure part: what the events mean for one location at one moment."""
    live = []
    for event in events:
        ttl = EVENT_TTL_HOURS["critical" if event["critical"] else "non_critical"]
        # no timestamp -> treat as fresh rather than silently drop
        age = 0.0 if event["published"] is None else (now - event["published"]).total_seconds() / 3600.0
        if age <= ttl:
            live.append(event)

    def is_near(place):
        return lat is not None and _distance_m(lat, lng, place["lat"], place["lng"]) <= CRITICAL_RADIUS_M

    # which publishers report each critical event
    reports = {}
    for event in live:
        if not event["critical"]:
            continue
        family = _SAME_EVENT.get(event["keyword"], event["keyword"])
        if event["keyword"] in CITY_WIDE_KEYWORDS:
            scopes = [("city", None)]
        else:
            scopes = [(p["name"], p) for p in event["places"]]
        for name, place in scopes:
            entry = reports.setdefault((family, name), {"sources": set(), "place": place, "event": event})
            entry["sources"].add(_publisher(event["source"]))

    result = {"hard_cap": False, "delta": 0.0, "reason": None, "events": live}
    unconfirmed_near = None
    for (_family, name), entry in reports.items():
        keyword, place = entry["event"]["keyword"], entry["place"]
        if place is not None and not is_near(place):
            continue
        where = "Mumbai" if place is None else name
        if len(entry["sources"]) >= CRITICAL_MIN_SOURCES:
            result["hard_cap"] = True
            result["reason"] = f"{keyword.upper()} reported in {where} by {len(entry['sources'])} sources"
            return result
        unconfirmed_near = f"Unconfirmed {keyword} report near {where} ({entry['event']['source']})"

    if unconfirmed_near:
        result["delta"], result["reason"] = 0.3, unconfirmed_near
        result["unconfirmed_critical"] = True
        return result

    distinct = {}
    for event in live:
        place = event["places"][0]["name"] if event["places"] else None
        distinct.setdefault((_SAME_EVENT.get(event["keyword"], event["keyword"]), place), event)
    if distinct:
        top = next(iter(distinct.values()))
        result["delta"] = round(min(0.3, len(distinct) * 0.1), 2)
        result["reason"] = f"{top['keyword'].capitalize()} reported in Mumbai ({top['source']})"
    return result


def get_news_statuses(points: list, now: datetime | None = None) -> list:
    """get_news_status() for many (lat, lng) points with a single read of the feeds."""
    events, state = _cache.get("mumbai", fetch_events)
    if state == "missing":
        missing = {"available": False, "stale": False, "hard_cap": False, "delta": 0.0, "reason": None, "events": []}
        return [dict(missing) for _ in points]
    now = now or datetime.now(timezone.utc)
    events = nlp_service.current_events(events)  # drops court cases, hoaxes, figures of speech
    return [{"available": True, "stale": state == "stale", **evaluate(events, lat, lng, now)} for lat, lng in points]


def get_news_status(lat: float | None = None, lng: float | None = None, now: datetime | None = None) -> dict:
    """
    Returns:
        {
            "available": bool,     # False -> no source could be read, ignore the news factor
            "stale": bool,         # True -> from an earlier successful read
            "hard_cap": bool,      # True -> caller must force score to 100/RED
            "delta": 0.0-0.3,      # feeds normalize_news_delta() if not hard_cap
            "reason": str | None,
            "events": [...],
        }
    """
    return get_news_statuses([(lat, lng)], now)[0]


def normalize_news_delta(delta: float) -> float:
    """delta comes from get_news_status() (0.0-0.3). This produces the
    actual 0-100 news_score the 7% weight multiplies against."""
    return round(min(1.0, delta / 0.3) * 100, 2)
