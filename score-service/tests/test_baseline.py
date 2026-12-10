"""
Baseline tests: they record what the score service does TODAY, before any fix.

They are not a statement that the behaviour is right. Tests in KnownProblems pin behaviour that
Phase 1 is meant to change; when a phase changes something on purpose, the matching test changes
with it, so every difference is visible in the diff.

Run from score-service/:  .venv\\Scripts\\python -m unittest discover -s tests -v
No network is used: weather and news calls are replaced with fakes.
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

import db  # noqa: E402
import festival_table  # noqa: E402
import hex_data  # noqa: E402
import main  # noqa: E402
import new_scores  # noqa: E402
import news_service  # noqa: E402
import score_engine  # noqa: E402
import time_service  # noqa: E402
import weather_service  # noqa: E402
from models import CommunityReport  # noqa: E402

NOON_IST = datetime(2026, 12, 9, 6, 30, tzinfo=timezone.utc)  # Wednesday, no festival
BANDRA = (19.0596, 72.8295)


def report(severity, hours_old=0, verified=True):
    return CommunityReport(severity=severity, timestamp=NOON_IST - timedelta(hours=hours_old), verified=verified)


class FakeResponse:
    def __init__(self, body):
        self.body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self.body


def news_for(title, hours_old=1):
    article = {
        "title": title,
        "publishedAt": (NOON_IST - timedelta(hours=hours_old)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": {"name": "test"},
    }
    with mock.patch.object(news_service.requests, "get", return_value=FakeResponse({"articles": [article]})):
        return news_service.get_news_status(NOON_IST)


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
        self.assertEqual([m for _, _, m in festival_table.FESTIVAL_TABLE], [1.3, 1.2, 1.25, 1.15])


class Factors(unittest.TestCase):
    def test_hex_data_loads(self):
        self.assertEqual(len(hex_data.HEX_LOOKUP), 12911)

    def test_crime_and_infra_for_a_known_place(self):
        self.assertEqual(score_engine.crime_score(*BANDRA), 76.8)
        self.assertEqual(score_engine.infra_score(*BANDRA), 8.78)

    def test_outside_the_data_area_is_neutral(self):
        self.assertEqual(score_engine.crime_score(28.61, 77.21), 50.0)
        self.assertEqual(score_engine.infra_score(28.61, 77.21), 50.0)

    def test_time_buckets_are_read_in_ist(self):
        def at(hour_ist):
            return time_service.time_score(NOON_IST.replace(hour=0, minute=0) + timedelta(hours=hour_ist - 5.5))
        self.assertEqual([at(h) for h in (1, 3, 7, 12, 15, 18, 21, 23)], [90.0, 70.0, 20.0, 20.0, 30.0, 40.0, 60.0, 80.0])

    def test_crowd_curve(self):
        got = [new_scores.crowd_score(n, NOON_IST) for n in (0, 1, 2, 3, 40, 41)]
        self.assertEqual(got, [70.0, 46.67, 23.33, 10.0, 10.0, 21.5])

    def test_unverified_reports_are_ignored(self):
        self.assertEqual(new_scores.community_report_score([report(5, verified=False)], now=NOON_IST), 0.0)

    def test_weather_score_and_failure_fallback(self):
        body = {"weather": [{"id": 502}], "main": {"temp": 39}, "wind": {"speed": 3}, "visibility": 800}
        with mock.patch.object(weather_service.requests, "get", return_value=FakeResponse(body)):
            self.assertEqual(weather_service.get_weather_score(*BANDRA), 86.0)
        with mock.patch.object(weather_service.requests, "get",
                               side_effect=weather_service.requests.exceptions.ConnectionError()):
            self.assertEqual(weather_service.get_weather_score(*BANDRA), 50.0)


class Endpoint(unittest.TestCase):
    def setUp(self):
        self.patches = [
            mock.patch.object(db, "DB_PATH", ":memory:"),
            mock.patch.object(main, "get_weather_score", return_value=20.0),
            mock.patch.object(main, "get_news_status", return_value={"hard_cap": False, "delta": 0.0}),
        ]
        for p in self.patches:
            p.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def post(self, key="test-key", **body):
        payload = {"lat": BANDRA[0], "lng": BANDRA[1], "crowd_count": 5, **body}
        return self.client.post("/score", json=payload, headers={"X-API-Key": key})

    def test_health(self):
        self.assertEqual(self.client.get("/health").json(), {"status": "ok"})

    def test_response_shape(self):
        body = self.post().json()
        self.assertEqual(set(body), {"score", "zone", "breakdown", "fallback"})
        self.assertEqual(set(body["breakdown"]), set(score_engine.WEIGHTS))

    def test_total_is_the_weighted_sum(self):
        body = self.post().json()
        expected = sum(body["breakdown"][f] * w for f, w in score_engine.WEIGHTS.items())
        self.assertAlmostEqual(body["score"], expected, places=1)

    def test_solo_multiplier(self):
        self.assertAlmostEqual(self.post(solo=True).json()["score"], self.post().json()["score"] * 1.08, places=1)

    def test_wrong_key_is_rejected(self):
        self.assertEqual(self.post(key="nope").status_code, 401)

    def test_bad_input_is_rejected(self):
        self.assertEqual(self.post(lat=200).status_code, 422)
        self.assertEqual(self.post(crowd_count=-1).status_code, 422)


class KnownProblems(unittest.TestCase):
    """Current behaviour that is wrong. Phase 1 changes these tests."""

    def test_bombay_headline_triggers_city_wide_hard_cap(self):
        self.assertTrue(news_for("Bombay High Court adjourns Mumbai property case")["hard_cap"])

    def test_film_shooting_triggers_city_wide_hard_cap(self):
        self.assertTrue(news_for("Mumbai: film shooting wraps up in Bandra")["hard_cap"])

    def test_ceasefire_counts_as_a_fire(self):
        self.assertEqual(news_for("Mumbai investors cheer Gaza ceasefire")["delta"], 0.1)

    def test_news_older_than_the_ttl_is_ignored(self):
        # NewsAPI's free plan delays articles by about 24 h, so nothing it returns passes this.
        self.assertEqual(news_for("Mumbai flood warning", hours_old=24)["events"], [])

    def test_community_age_cancels_out(self):
        fresh = new_scores.community_report_score([report(5)] * 3, now=NOON_IST)
        old = new_scores.community_report_score([report(5, hours_old=23)] * 3, now=NOON_IST)
        self.assertEqual((fresh, old), (100.0, 100.0))

    def test_adding_mild_reports_lowers_the_score(self):
        self.assertEqual(new_scores.community_report_score([report(5)] * 3 + [report(1)] * 3, now=NOON_IST), 60.0)

    def test_calm_noon_never_reaches_orange(self):
        zones = Counter()
        for h in hex_data.HEX_LOOKUP.values():
            total = sum(score_engine.WEIGHTS[k] * v for k, v in {
                "crime": score_engine.crime_score(h["lat"], h["lng"]), "time": 20.0, "community_reports": 0.0,
                "crowd": 70.0, "infra": score_engine.infra_score(h["lat"], h["lng"]), "weather": 10.0, "news": 0.0,
            }.items())
            zones[score_engine.classify_zone(total)] += 1
        self.assertEqual(set(zones), {"GREEN", "YELLOW"})

    def test_the_two_festival_tables_disagree(self):
        ganesh_in_time_service = {(m, d) for m, d, _, name in time_service.MUMBAI_FESTIVALS if "Ganesh" in name}
        self.assertEqual(festival_table.festival_multiplier(date(2026, 9, 15)), 1.3)
        self.assertNotIn((9, 15), ganesh_in_time_service)


if __name__ == "__main__":
    unittest.main()
