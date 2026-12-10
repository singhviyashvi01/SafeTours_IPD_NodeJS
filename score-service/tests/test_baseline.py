"""
Tests of the score service. `Limits` guards the values the team chose; the Fixed* classes replace
the Phase 0 tests that recorded the old faults.

Run from score-service/:  .venv\\Scripts\\python -m unittest discover -s tests -v
No network is used: weather, news and calendar calls are replaced with fakes.
"""

import os
import sys
import unittest
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ["HEX_DATA_FILE"] = os.path.join(ROOT, "hex_scores_enriched.json")
os.environ["SAFETOURS_API_KEY"] = "test-key"  # test value only, never the real one

from fastapi.testclient import TestClient  # noqa: E402

import cache  # noqa: E402
import calendar_service  # noqa: E402
import db  # noqa: E402
import hex_data  # noqa: E402
import main  # noqa: E402
import new_scores  # noqa: E402
import news_service  # noqa: E402
import score_engine  # noqa: E402
import time_service  # noqa: E402
import weather_service  # noqa: E402
from models import CommunityReport  # noqa: E402

# only the committed snapshot, so results do not depend on what was downloaded on this PC
calendar_service.CACHE_FILE = os.path.join(ROOT, "tests", "no-such-cache.json")

NOON_IST = datetime(2026, 12, 9, 6, 30, tzinfo=timezone.utc)  # Wednesday, no festival
BANDRA = (19.0596, 72.8295)
ANDHERI = (19.1197, 72.8464)
DELHI = (28.61, 77.21)


def report(severity, hours_old=0, verified=True):
    return CommunityReport(severity=severity, timestamp=NOON_IST - timedelta(hours=hours_old), verified=verified)


def community(reports):
    return new_scores.community_report_score(reports, now=NOON_IST)


def article(title, source="Paper A", hours_old=1):
    return {"title": title, "text": title, "source": source, "published": NOON_IST - timedelta(hours=hours_old)}


def news(articles, at=BANDRA):
    return news_service.evaluate(news_service.extract_events(articles), at[0], at[1], NOON_IST)


class FakeResponse:
    def __init__(self, body):
        self.body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self.body


class Limits(unittest.TestCase):
    """Values chosen by the team. They must not change without approval."""

    def test_weights(self):
        self.assertEqual(score_engine.WEIGHTS, {
            "crime": 0.35, "time": 0.15, "community_reports": 0.15, "crowd": 0.10,
            "infra": 0.10, "weather": 0.08, "news": 0.07,
        })

    def test_zones(self):
        got = [score_engine.classify_zone(s) for s in (0, 30, 30.01, 55, 55.01, 75, 75.01, 100)]
        self.assertEqual(got, ["GREEN", "GREEN", "YELLOW", "YELLOW", "ORANGE", "ORANGE", "RED", "RED"])

    def test_other_constants(self):
        self.assertEqual(main.SOLO_MULTIPLIER, 1.08)
        self.assertEqual((new_scores.CROWD_LOW, new_scores.CROWD_HIGH, new_scores.CROWD_ISOLATION_CAP), (3, 40, 70.0))
        self.assertEqual((new_scores.MIN_VERIFIED_REPORTS, new_scores.RECENCY_WINDOW_HOURS), (3, 24.0))
        self.assertEqual(news_service.EVENT_TTL_HOURS, {"critical": 12, "non_critical": 6})
        self.assertEqual({k: v[0] for k, v in calendar_service.MULTIPLIER_RULES.items()},
                         {"ganesh_chaturthi": 1.3, "navratri": 1.2, "diwali": 1.25, "new_years_eve": 1.15})


class Factors(unittest.TestCase):
    def test_hex_data_loads(self):
        self.assertEqual(len(hex_data.HEX_LOOKUP), 12911)

    def test_crime_and_infra_for_a_known_place(self):
        self.assertEqual(score_engine.crime_score(*BANDRA), 76.8)
        self.assertEqual(score_engine.infra_score(*BANDRA), 8.78)

    def test_time_buckets_are_read_in_ist(self):
        def at(hour_ist):
            return time_service.time_score(NOON_IST.replace(hour=0, minute=0) + timedelta(hours=hour_ist - 5.5))
        self.assertEqual([at(h) for h in (1, 3, 7, 12, 15, 18, 21, 23)], [90.0, 70.0, 20.0, 20.0, 30.0, 40.0, 60.0, 80.0])

    def test_crowd_curve(self):
        got = [new_scores.crowd_score(n, NOON_IST) for n in (0, 1, 2, 3, 40, 41)]
        self.assertEqual(got, [70.0, 46.67, 23.33, 10.0, 10.0, 21.5])

    def test_unverified_reports_are_ignored(self):
        self.assertEqual(community([report(5, verified=False)]), 0.0)


class FixedCommunity(unittest.TestCase):
    def test_age_counts(self):
        self.assertEqual(community([report(5)] * 3), 100.0)
        self.assertLess(community([report(5, hours_old=23)] * 3), 10.0)

    def test_more_reports_never_lower_the_score(self):
        reports, last = [], 0.0
        for r in [report(5), report(1), report(1), report(2, 20), report(3, 5), report(1, 23)]:
            reports.append(r)
            score = community(reports)
            self.assertGreaterEqual(score, last)
            last = score

    def test_below_three_reports_is_still_damped(self):
        self.assertEqual(community([report(5)]), 33.33)

    def test_expired_reports_do_not_count_towards_the_minimum(self):
        self.assertEqual(community([report(5), report(5, 30), report(5, 48)]), 33.33)


class FixedNews(unittest.TestCase):
    def test_false_positives_are_gone(self):
        for title in (
            "Bombay High Court adjourns Mumbai property case",
            "Mumbai: film shooting wraps up in Bandra",
            "Mumbai investors cheer Gaza ceasefire",
            "Patriots gather in Mumbai for the parade",
            "Mumbai police say bomb call in Bandra was a hoax",
            "No flood in Bandra, Mumbai civic body clarifies",
            "Mumbai local rush-hour commute derailed after glitches",
            "Dry Kutch forces rare birds to flood Mumbai",
        ):
            result = news([article(title), article(title + " today", "Paper B")])
            self.assertEqual((result["hard_cap"], result["delta"]), (False, 0.0), title)

    def test_two_publishers_force_red_only_near_the_place(self):
        two = [article("Stampede at Bandra station", "Paper A"), article("Several hurt in Bandra stampede", "Paper B")]
        self.assertTrue(news(two, BANDRA)["hard_cap"])
        far = news(two, ANDHERI)
        self.assertEqual((far["hard_cap"], far["delta"]), (False, 0.1))

    def test_one_publisher_is_not_enough(self):
        one = [article("Stampede at Bandra station", "The Hindu"), article("Bandra stampede: many hurt", "Hindu")]
        result = news(one)
        self.assertEqual((result["hard_cap"], result["delta"]), (False, 0.3))
        self.assertIn("Unconfirmed", result["reason"])

    def test_a_copied_headline_is_one_source(self):
        copied = [article("Stampede at Bandra station", "Paper A"), article("Stampede at Bandra station", "Paper B")]
        self.assertFalse(news(copied)["hard_cap"])

    def test_cyclone_is_city_wide(self):
        two = [article("Cyclone nears Mumbai coast", "Paper A"), article("Mumbai braces for cyclone", "Paper B")]
        self.assertTrue(news(two, ANDHERI)["hard_cap"])

    def test_event_ttl_still_applies(self):
        self.assertEqual(news([article("Mumbai flood warning", hours_old=24)])["events"], [])

    def test_iso_dates_are_read(self):
        xml = "<item><title>x</title><pubDate>2026-12-09T11:00:00+05:30</pubDate></item>"
        self.assertEqual(news_service.parse_rss(xml, "A")[0]["published"], datetime(2026, 12, 9, 5, 30, tzinfo=timezone.utc))

    def test_set_on_fire_is_not_a_building_fire(self):
        self.assertEqual(news([article("Mumbai man set her on fire in an attempt to hide evidence")])["delta"], 0.0)
        self.assertEqual(news([article("Mumbai mob: bus set on fire")])["delta"], 0.1)
        self.assertEqual(news([article("Fire in Dadar shop")])["delta"], 0.1)

    def test_rss_parsing(self):
        xml = ("<rss><channel><item><title><![CDATA[Fire breaks out in Dadar]]></title>"
               "<description>&lt;p&gt;Two hurt&lt;/p&gt;</description>"
               "<pubDate>Wed, 09 Dec 2026 11:00:00 +0530</pubDate></item></channel></rss>")
        [got] = news_service.parse_rss(xml, "Paper A")
        self.assertEqual(got["text"], "Fire breaks out in Dadar. Two hurt")
        self.assertEqual(got["published"], datetime(2026, 12, 9, 5, 30, tzinfo=timezone.utc))

    def test_all_sources_down_is_unavailable_not_calm(self):
        news_service._cache.clear()
        error = news_service.requests.exceptions.ConnectionError()
        with mock.patch.object(news_service.requests, "get", side_effect=error):
            self.assertFalse(news_service.get_news_status(*BANDRA)["available"])
        news_service._cache.clear()


class FixedCalendar(unittest.TestCase):
    def test_multipliers_match_the_old_2026_table(self):
        for first, last, value in (
            (date(2026, 9, 14), date(2026, 9, 20), 1.3), (date(2026, 10, 11), date(2026, 10, 20), 1.2),
            (date(2026, 11, 8), date(2026, 11, 12), 1.25), (date(2026, 12, 31), date(2026, 12, 31), 1.15),
        ):
            for day, want in ((first, value), (last, value), (last + timedelta(days=1), 1.0)):
                self.assertEqual(calendar_service.festival_multiplier(day), want, day)

    def test_next_year_needs_no_editing(self):
        self.assertEqual(calendar_service.festival_multiplier(date(2027, 9, 4)), 1.3)
        self.assertEqual(calendar_service.day_type(date(2027, 10, 29)), "festival")

    def test_day_types(self):
        self.assertEqual(calendar_service.day_type(date(2026, 9, 15)), "festival")
        self.assertEqual(calendar_service.day_type(date(2026, 1, 26)), "holiday")
        self.assertEqual(calendar_service.day_type(date(2026, 12, 9)), "weekday")

    def test_ics_parsing(self):
        ics = ("BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20280101\r\nSUMMARY:Diwali/Deep\r\n avali\r\nEND:VEVENT\r\n")
        self.assertEqual(calendar_service.parse_ics(ics), [["2028-01-01", "diwali"]])

    def test_festival_day_is_the_mumbai_date(self):
        late_utc = datetime(2026, 9, 13, 20, 0, tzinfo=timezone.utc)  # already 14 September in Mumbai
        self.assertEqual(new_scores.crowd_score(5, late_utc), 13.0)


class FixedFeeds(unittest.TestCase):
    def test_cache_goes_fresh_stale_missing(self):
        now = [0.0]
        feed = cache.FeedCache("t", 10, 100, clock=lambda: now[0])
        calls = []

        def load():
            calls.append(1)
            if len(calls) > 1:
                raise OSError("down")
            return "v"

        self.assertEqual(feed.get("k", load), ("v", "fresh"))
        self.assertEqual(feed.get("k", load), ("v", "fresh"))
        self.assertEqual(len(calls), 1)
        now[0] = 20
        self.assertEqual(feed.get("k", load), ("v", "stale"))
        now[0] = 30
        feed.get("k", load)
        self.assertEqual(len(calls), 2)  # no retry within a minute of a failure
        now[0] = 200
        self.assertEqual(feed.get("k", load), (None, "missing"))

    def test_weather_is_scored_cached_and_never_invented(self):
        body = {"weather": [{"id": 502}], "main": {"temp": 39}, "wind": {"speed": 3}, "visibility": 800}
        weather_service._cache.clear()
        with mock.patch.object(weather_service.requests, "get", return_value=FakeResponse(body)) as get:
            self.assertEqual(weather_service.get_weather(*BANDRA), (86.0, False))
            weather_service.get_weather(*BANDRA)
            self.assertEqual(get.call_count, 1)
        weather_service._cache.clear()
        with mock.patch.object(weather_service.requests, "get", return_value=FakeResponse({"cod": 401})):
            self.assertEqual(weather_service.get_weather(*BANDRA), (None, False))
        weather_service._cache.clear()


class Endpoint(unittest.TestCase):
    CALM = {"available": True, "stale": False, "hard_cap": False, "delta": 0.0, "reason": None}

    def setUp(self):
        self.weather = mock.Mock(return_value=(20.0, False))
        self.news = mock.Mock(return_value=dict(self.CALM))
        self.patches = [
            mock.patch.object(db, "DB_PATH", ":memory:"),
            mock.patch.object(main, "refresh_if_old"),
            mock.patch.object(main.store, "log_features"),  # storage has its own tests
            mock.patch.object(main.store, "baselines", return_value={}),
            mock.patch.object(main, "get_weather", self.weather),
            mock.patch.object(main, "get_news_status", self.news),
        ]
        for p in self.patches:
            p.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def post(self, key="test-key", at=BANDRA, **body):
        payload = {"lat": at[0], "lng": at[1], "crowd_count": 5, **body}
        return self.client.post("/score", json=payload, headers={"X-API-Key": key})

    def test_health(self):
        self.assertEqual(self.client.get("/health").json(), {"status": "ok"})

    def test_response_shape(self):
        body = self.post().json()
        self.assertEqual(set(body), {"score", "zone", "breakdown", "fallback", "confidence",
                                     "unavailable", "stale", "reasons", "override", "top_factor",
                                     "engine", "highlights", "alert_score", "shadow"})
        self.assertEqual(set(body["breakdown"]), set(score_engine.WEIGHTS))

    def test_with_all_data_the_total_is_the_weighted_sum(self):
        body = self.post().json()
        expected = sum(body["breakdown"][f] * w for f, w in score_engine.WEIGHTS.items())
        self.assertAlmostEqual(body["score"], expected, places=1)
        self.assertEqual((body["confidence"], body["unavailable"]), (1.0, []))

    def test_missing_weather_is_left_out_not_invented(self):
        self.weather.return_value = (None, False)
        body = self.post().json()
        rest = {f: w for f, w in score_engine.WEIGHTS.items() if f != "weather"}
        expected = sum(body["breakdown"][f] * w for f, w in rest.items()) / sum(rest.values())
        self.assertAlmostEqual(body["score"], expected, places=1)
        self.assertEqual((body["unavailable"], body["confidence"]), (["weather"], 0.92))

    def test_stale_data_lowers_confidence(self):
        self.weather.return_value = (20.0, True)
        body = self.post().json()
        self.assertEqual((body["stale"], body["confidence"]), (["weather"], 0.96))

    def test_outside_the_data_area_is_unknown(self):
        body = self.post(at=DELHI, solo=True).json()
        self.assertEqual((body["score"], body["zone"], body["fallback"]), (None, "UNKNOWN", True))
        self.assertEqual(body["unavailable"], ["crime", "infra"])

    def test_confirmed_event_overrides_even_without_area_data(self):
        self.news.return_value = {**self.CALM, "hard_cap": True, "reason": "STAMPEDE reported nearby"}
        for at in (BANDRA, DELHI):
            body = self.post(at=at).json()
            self.assertEqual((body["score"], body["zone"], body["override"]), (100.0, "RED", "STAMPEDE reported nearby"))

    def test_unknown_crowd_is_left_out(self):
        body = self.post(crowd_count=None).json()
        self.assertEqual((body["breakdown"]["crowd"], body["unavailable"], body["confidence"]), (None, ["crowd"], 0.9))

    def batch(self, cells, **extra):
        return self.client.post("/score/batch", json={"cells": cells, **extra}, headers={"X-API-Key": "test-key"})

    def test_batch_matches_single_scoring(self):
        cell = {"id": "a", "lat": BANDRA[0], "lng": BANDRA[1], "crowd_count": 5}
        far = {"id": "b", "lat": DELHI[0], "lng": DELHI[1]}
        calm = lambda points: [dict(self.CALM, events=[]) for _ in points]
        with mock.patch.object(main, "get_news_statuses", side_effect=calm):
            body = self.batch([cell, dict(cell, id="c"), far], at=NOON_IST.isoformat()).json()
        got = {r["id"]: r for r in body["results"]}
        self.assertEqual(got["a"]["score"], got["c"]["score"])
        self.assertEqual((got["b"]["zone"], got["b"]["score"]), ("UNKNOWN", None))
        self.assertEqual(self.weather.call_count, 2)  # one reading per area, not per cell
        self.assertEqual(got["a"]["breakdown"]["time"], 20.0)  # scored for `at`

    def test_batch_limits(self):
        self.assertEqual(self.batch([]).status_code, 422)
        self.assertEqual(self.client.post("/score/batch", json={"cells": []}).status_code, 422)

    def test_solo_multiplier(self):
        self.assertAlmostEqual(self.post(solo=True).json()["score"], self.post().json()["score"] * 1.08, places=1)

    def test_wrong_key_is_rejected(self):
        self.assertEqual(self.post(key="nope").status_code, 401)

    def test_bad_input_is_rejected(self):
        self.assertEqual(self.post(lat=200).status_code, 422)
        self.assertEqual(self.post(crowd_count=-1).status_code, 422)


class LeftForPhase3(unittest.TestCase):
    def test_calm_noon_never_reaches_orange(self):
        zones = Counter()
        for h in hex_data.HEX_LOOKUP.values():
            total = sum(score_engine.WEIGHTS[k] * v for k, v in {
                "crime": score_engine.crime_score(h["lat"], h["lng"]), "time": 20.0, "community_reports": 0.0,
                "crowd": 70.0, "infra": score_engine.infra_score(h["lat"], h["lng"]), "weather": 10.0, "news": 0.0,
            }.items())
            zones[score_engine.classify_zone(total)] += 1
        self.assertEqual(set(zones), {"GREEN", "YELLOW"})


if __name__ == "__main__":
    unittest.main()
