"""
Tests of engine v2, the crowd baseline, the local store and the engine modes. No network.
"""

import asyncio
import json
import os
import random
import sys
import tempfile
import unittest
from datetime import timedelta
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "tests"))

import test_baseline  # noqa: E402,F401  (sets the test environment and the calendar snapshot)
from fastapi.testclient import TestClient  # noqa: E402

import ahp  # noqa: E402
import crowd_model  # noqa: E402
import db  # noqa: E402
import engine_v2  # noqa: E402
import main  # noqa: E402
import scenarios as sc  # noqa: E402
import score_engine  # noqa: E402
import shadow_report  # noqa: E402
import store  # noqa: E402
from models import CommunityReport  # noqa: E402

CALM = {"available": True, "delta": 0.0}


def v2(**over):
    args = {"lat": sc.BANDRA[0], "lng": sc.BANDRA[1], "crowd_count": None, "community_reports": [],
            "weather_val": 10.0, "news_status": CALM, "now": sc.NOON}
    args.update(over)
    return engine_v2.compute(**args)


class Scenarios(unittest.TestCase):
    def test_every_scenario_lands_in_its_expected_zone(self):
        for s in sc.SCENARIOS:
            _old, new = sc.run(s)
            self.assertIn(new["zone"], s["expected"], f"{s['name']}: {new['score']}")


class Properties(unittest.TestCase):
    def test_more_danger_never_lowers_the_score(self):
        rng = random.Random(7)
        places = [sc.BANDRA, sc.QUIET, sc.REMOTE]
        for _ in range(300):
            lat, lng = rng.choice(places)
            now = rng.choice([sc.NOON, sc.ONE_AM])
            weather, delta = rng.uniform(0, 100), rng.choice([0.0, 0.1, 0.2])
            listed = sc.reports(now, witnesses=rng.randint(0, 2))
            solo = rng.random() < 0.5
            base = v2(lat=lat, lng=lng, now=now, weather_val=weather, community_reports=listed,
                      news_status={"delta": delta}, activity=0.5)
            for worse in (
                {"weather_val": min(100.0, weather + rng.uniform(1, 30))},
                {"community_reports": listed + sc.reports(now, "Fire", 5, 1)},
                {"news_status": {"delta": delta + 0.1}},
                {"solo": True} if not solo else {},
            ):
                args = {"lat": lat, "lng": lng, "now": now, "weather_val": weather, "community_reports": listed,
                        "news_status": {"delta": delta}, "activity": 0.5, **worse}
                self.assertGreaterEqual(v2(**args)["score"], base["score"] - 0.01, worse)

    def test_scores_stay_between_0_and_100(self):
        worst = v2(lat=sc.REMOTE[0], lng=sc.REMOTE[1], now=sc.ONE_AM, weather_val=100.0, crowd_count=500, solo=True,
                   community_reports=sc.reports(sc.ONE_AM, "Fire", 5, 20), news_status={"delta": 0.3, "unconfirmed_critical": True})
        self.assertTrue(90 < worst["score"] <= 100)

    def test_weights_are_the_team_weights(self):
        self.assertIs(engine_v2.WEIGHTS, score_engine.WEIGHTS)

    def test_one_witness_counts_less_than_three(self):
        one = v2(community_reports=sc.reports(sc.NOON, witnesses=1))
        three = v2(community_reports=sc.reports(sc.NOON, witnesses=3))
        self.assertLess(one["score"], three["score"])

    def test_thin_data_lowers_confidence_and_raises_the_alert_score(self):
        full = v2(crowd_count=10, baseline=sc.USUAL_30)
        thin = v2(weather_val=None)
        self.assertLess(thin["confidence"], full["confidence"])
        self.assertGreater(thin["alert_score"] - thin["score"], full["alert_score"] - full["score"])

    def test_missing_data_is_not_invented(self):
        got = v2(weather_val=None, news_status={"available": False})
        self.assertEqual(sorted(got["unavailable"]), ["crowd", "news", "weather"])


class CrowdBaseline(unittest.TestCase):
    def weekly(self, counts):
        return [(sc.NOON - timedelta(weeks=i + 1), n) for i, n in enumerate(counts)]

    def test_needs_three_weeks(self):
        self.assertIsNone(crowd_model.baseline(self.weekly([30, 30]), sc.NOON))
        self.assertEqual(crowd_model.baseline(self.weekly([30, 31, 29]), sc.NOON)["expected"], 30.0)

    def test_one_odd_day_does_not_move_it(self):
        self.assertEqual(crowd_model.baseline(self.weekly([30, 30, 200, 30, 30, 30]), sc.NOON)["expected"], 30.0)

    def test_a_rising_trend_is_followed(self):
        self.assertGreater(crowd_model.baseline(self.weekly([60, 55, 20, 20, 20, 20]), sc.NOON)["expected"], 30)

    def test_other_hours_do_not_count(self):
        shifted = [(moment + timedelta(hours=3), n) for moment, n in self.weekly([30, 30, 30])]
        self.assertIsNone(crowd_model.baseline(shifted, sc.NOON))


class Storage(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        patcher = mock.patch.object(db, "DB_PATH", os.path.join(self.folder.name, "t.db"))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.folder.cleanup)
        asyncio.run(store.init())

    def test_history_becomes_a_baseline_and_empty_snapshots_count_as_zero(self):
        async def go():
            for week, n in enumerate([12, 12, 0, 12], start=1):
                await store.add_observation(sc.NOON - timedelta(weeks=week), 25, {"hexA": n})
            await store.add_observation(sc.NOON - timedelta(weeks=5), 3, {"hexA": 3})  # too few users: ignored
            return await store.baselines(["hexA", "never-seen"], sc.NOON, 20)

        got = asyncio.run(go())
        self.assertEqual(list(got), ["hexA"])
        self.assertEqual((got["hexA"]["expected"], got["hexA"]["weeks"]), (12.0, 4))

    def test_feature_log_keeps_one_row_per_hex_and_hour(self):
        async def go():
            row = ("hexA", sc.NOON, 20.0, "GREEN", 40.0, "YELLOW", {"night": 0})
            await store.log_features([row])
            await store.log_features([row])
            async with db.get_db() as conn:
                async with conn.execute("SELECT v1, v1_zone, v2, v2_zone, features FROM feature_log") as cursor:
                    return await cursor.fetchall()

        rows = asyncio.run(go())
        self.assertEqual(len(rows), 1)
        summary = shadow_report.summarise(rows)
        self.assertEqual((summary["higher"], summary["same_zone"]), (1, 0))
        self.assertEqual(json.loads(rows[0][4]), {"night": 0})


class Modes(unittest.TestCase):
    CALM = test_baseline.Endpoint.CALM

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        for patcher in (
            mock.patch.object(db, "DB_PATH", os.path.join(self.folder.name, "t.db")),
            mock.patch.object(main, "refresh_if_old"),
            mock.patch.object(main, "get_weather", return_value=(10.0, False)),
            mock.patch.object(main, "get_news_status", return_value=dict(self.CALM)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self.folder.cleanup)
        asyncio.run(db.init_db())
        asyncio.run(store.init())
        self.client = TestClient(main.app)

    def post(self, path="/score", body=None, key="test-key"):
        body = body or {"lat": sc.BANDRA[0], "lng": sc.BANDRA[1], "crowd_count": 5}
        return self.client.post(path, json=body, headers={"X-API-Key": key})

    def logged(self):
        async def go():
            async with db.get_db() as conn:
                async with conn.execute("SELECT COUNT(*) FROM feature_log") as cursor:
                    return (await cursor.fetchone())[0]
        return asyncio.run(go())

    def in_mode(self, mode):
        with mock.patch.object(main, "ENGINE_MODE", mode):
            return self.post().json()

    def test_shadow_serves_v1_and_logs_v2(self):
        old, shadow = self.in_mode("v1"), self.in_mode("shadow")
        self.assertEqual((shadow["score"], shadow["zone"], shadow["engine"]), (old["score"], old["zone"], "v1"))
        self.assertIsNone(old["shadow"])
        self.assertIsNotNone(shadow["shadow"]["score"])
        self.assertEqual(self.logged(), 1)

    def test_v2_mode_serves_v2(self):
        shadow, new = self.in_mode("shadow"), self.in_mode("v2")
        self.assertEqual((new["engine"], new["score"]), ("v2", shadow["shadow"]["score"]))
        self.assertIsNotNone(new["alert_score"])

    def test_a_failing_v2_never_breaks_scoring(self):
        with mock.patch.object(main.engine_v2, "compute", side_effect=ValueError("boom")), \
                self.assertLogs("score-service", "ERROR"):
            got = self.in_mode("v2")
        self.assertEqual(got["engine"], "v1")
        self.assertIsNotNone(got["score"])

    def test_observations_are_stored_and_protected(self):
        body = {"at": sc.NOON.isoformat(), "total": 30, "counts": {"hexA": 4}}
        self.assertEqual(self.post("/crowd/observations", body).json(), {"stored": True})
        self.assertEqual(self.post("/crowd/observations", body, key="nope").status_code, 401)


class Ahp(unittest.TestCase):
    def test_ratios_of_the_weights_give_the_weights_back(self):
        weights, ratio = ahp.weigh(ahp.FACTORS, ahp.PAIRS)
        for factor, value in score_engine.WEIGHTS.items():
            self.assertAlmostEqual(weights[factor], value, places=6)
        self.assertAlmostEqual(ratio, 0.0, places=6)

    def test_contradicting_answers_are_flagged(self):
        pairs = {("a", "b"): 9, ("a", "c"): 1 / 9, ("b", "c"): 9}
        self.assertGreater(ahp.weigh(["a", "b", "c"], pairs)[1], 0.1)


if __name__ == "__main__":
    unittest.main()
