"""The learned model and the MSTL baseline."""

import math
import os
import sys
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import numpy as np

import crowd_model
import risk_model
import scenarios
import score_engine
import seasonal

NOW = datetime(2026, 12, 9, 12, 30, tzinfo=timezone.utc)  # an ordinary Wednesday, 18:00 in Mumbai


def history(weeks=6, step=1, now=NOW, extra=lambda hours_ago: 0):
    """Hourly samples with a daily and weekly rhythm."""
    rng = np.random.default_rng(3)
    out = []
    for ago in range(weeks * 168, 1, -step):
        moment = now - timedelta(hours=ago)
        h = seasonal.hour_index(moment)
        usual = 50 + 30 * math.sin(2 * math.pi * (h % 24 - 6) / 24) - (15 if h >= 120 else 0)
        out.append((moment, max(0, rng.poisson(usual)) + extra(ago)))
    return out


class Mstl(unittest.TestCase):
    def setUp(self):
        crowd_model.reset_profiles()

    def current(self, samples, now=NOW, key="hex"):
        return crowd_model.current(key, samples, now, [5])

    def test_learns_the_daily_and_weekly_pattern(self):
        found = self.current(history())
        self.assertEqual(found["method"], "mstl")
        usual = 50 + 30 * math.sin(2 * math.pi * (18 - 6) / 24)
        self.assertAlmostEqual(found["expected"], usual, delta=8)
        self.assertFalse(found["building"])

    def test_notices_a_crowd_that_keeps_building_up(self):
        found = self.current(history(extra=lambda ago: 35 if ago <= 14 else 0))
        self.assertTrue(found["building"])

    def test_one_busy_hour_is_not_a_build_up(self):
        found = self.current(history(extra=lambda ago: 200 if ago == 2 else 0))
        self.assertFalse(found["building"])

    def test_sparse_history_falls_back_to_the_median(self):
        found = self.current(history(step=24 * 7))  # one sample a week at this hour
        self.assertEqual(found["method"], "median")

    def test_too_little_history_gives_nothing(self):
        self.assertIsNone(self.current(history(weeks=2)))

    def test_the_fit_is_reused_and_limited_per_call(self):
        samples = history()
        with mock.patch.object(seasonal, "fit", wraps=seasonal.fit) as fit:
            budget = [1]
            crowd_model.current("a", samples, NOW, budget)
            crowd_model.current("a", samples, NOW + timedelta(hours=1), budget)
            second = crowd_model.current("b", samples, NOW, budget)
        self.assertEqual(fit.call_count, 1)
        self.assertEqual(second["method"], "median")

    def test_a_failing_fit_is_not_fatal(self):
        with mock.patch.object(seasonal, "fit", side_effect=ValueError("boom")), self.assertLogs("score-service", "ERROR"):
            self.assertEqual(self.current(history())["method"], "median")

    def test_the_engine_explains_a_build_up(self):
        baseline = {"expected": 30.0, "scale": 6.0, "weeks": 6, "confidence": 1.0, "building": True}
        r = score_engine.compute_score(*scenarios.BANDRA, 36, [], 10.0, {"available": True, "delta": 0.0}, now=NOW, baseline=baseline)
        self.assertIn("Crowd has been building up for hours", r["highlights"])


class LearnedModel(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = risk_model.load()

    def score(self, **values):
        base = {f: 20.0 for f in risk_model.FACTORS}
        base.update({"night": 0, "isolation": 0.3, "far_police": 0.2, "far_hospital": 0.2, "festival": 0})
        base.update(values)
        return self.model.predict([risk_model.vector(base)])[0]

    def test_it_loads(self):
        self.assertIsNotNone(self.model)

    def test_more_danger_never_lowers_the_score(self):
        rng = np.random.default_rng(5)
        low = rng.random((300, len(risk_model.FEATURES)))
        high = np.minimum(1.0, low + rng.random(low.shape) * (rng.random(low.shape) < 0.3))
        for a, b in zip(self.model.predict(low.tolist(), explain=False), self.model.predict(high.tolist(), explain=False)):
            self.assertGreaterEqual(b["score"] + 1e-6, a["score"])

    def test_scores_stay_in_range_and_upper_is_not_below(self):
        for r in (self.score(), self.score(crime=100.0, night=1, isolation=1.0, far_police=1.0, weather=90.0)):
            self.assertTrue(0 <= r["score"] <= r["upper"] <= 100, r)

    def test_missing_values_are_accepted(self):
        self.assertTrue(0 <= self.score(weather=None, news=None, crowd=None)["score"] <= 100)

    def test_a_dangerous_place_gets_reasons(self):
        r = self.score(crime=90.0, night=1, isolation=1.0, time=90.0)
        self.assertTrue(r["reasons"])

    def test_one_call_equals_many_calls(self):
        requests = []
        for s in scenarios.SCENARIOS:
            c, (lat, lng) = s["conditions"], s["place"]
            requests.append({"lat": lat, "lng": lng, "crowd_count": c.get("crowd"), "community_reports": c.get("reports", []),
                             "weather_val": c.get("weather", 10.0), "news_status": {"available": True, "delta": 0.0},
                             "now": s["now"], "activity": c.get("activity"), "baseline": c.get("baseline")})
        many = score_engine.compute_many(requests, model=self.model)
        for request, together in zip(requests, many):
            self.assertEqual(score_engine.compute_score(model=self.model, **request), together)

    def row(self, isolation):
        values = {f: 20.0 for f in risk_model.FACTORS}
        values.update({"night": 1, "isolation": isolation, "far_police": 0.2, "far_hospital": 0.2, "festival": 0})
        return risk_model.vector(values)

    def test_a_guessed_crowd_counts_less_than_a_counted_one(self):
        empty = self.row(1.0)
        counted, guessed, unknown = (self.model.predict([empty], trust=[t])[0]["score"] for t in (1.0, 0.5, 0.0))
        self.assertGreater(counted, guessed)
        self.assertGreater(guessed, unknown)
        # with no trust at all, the value given makes no difference
        self.assertAlmostEqual(self.model.predict([self.row(0.0)], trust=[0.0])[0]["score"], unknown, places=6)

    def test_a_guess_is_never_given_as_a_reason(self):
        got = self.model.predict([self.row(1.0)], trust=[0.5])[0]
        self.assertNotIn(risk_model.REASONS["isolation"], got["reasons"])

    def test_it_can_be_switched_off_or_missing(self):
        with mock.patch.dict(os.environ, {"RISK_MODEL": "rules"}):
            self.assertIsNone(risk_model.load())
        with self.assertLogs("score-service", "WARNING"):
            self.assertIsNone(risk_model.load("no-such-folder"))


if __name__ == "__main__":
    unittest.main()
