"""
Report and headline understanding. No network and no large model: the model is faked.
"""

import os
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "tests"))

import test_baseline  # noqa: E402,F401  (sets the test environment)
from fastapi.testclient import TestClient  # noqa: E402

import db  # noqa: E402
import main  # noqa: E402
import news_service  # noqa: E402
import scenarios as sc  # noqa: E402
from models import CommunityReport  # noqa: E402
from nlp import analyse, lexicon, nli, service  # noqa: E402


class FakeModel:
    """Supports exactly the statements it is told to; counts how often it was asked."""

    def __init__(self, supported=()):
        self.supported, self.calls = supported, 0

    def entailment(self, text, statements):
        self.calls += 1
        return [0.99 if any(s in statement for s in self.supported) else 0.01 for statement in statements]


def report(text, severity=1, ring=0, id="a", verified=True, category="Other"):
    return CommunityReport(severity=severity, timestamp=datetime.now(timezone.utc) - timedelta(hours=1),
                           verified=verified, id=id, category=category, text=text, ring=ring)


class Lexicon(unittest.TestCase):
    def check(self, text, aspect, direction):
        self.assertIn((aspect, direction), lexicon.read(text), text)

    def test_negation_means_opposite_things_for_hazards_and_protections(self):
        self.check("There is flooding here", "flooding", "raises")
        self.check("No flooding here today", "flooding", "lowers")
        self.check("Police are present", "police", "lowers")
        self.check("No police here", "police", "raises")

    def test_broken_and_repaired(self):
        self.check("Street lights are not working", "lighting", "raises")
        self.check("Street lights have been repaired", "lighting", "lowers")
        self.check("Autos are not available", "transport", "raises")

    def test_other_languages(self):
        self.check("raat ko yahan auto nahi milta", "transport", "raises")
        self.check("koi chor nahi hai", "theft", "lowers")
        self.check("सड़क पर पानी भर गया है", "flooding", "raises")
        self.check("काही मुले महिलांची छेड काढत आहेत", "harassment", "raises")

    def test_a_danger_beats_reassurance_in_the_same_text(self):
        got = analyse.report("Police are present but a man snatched my bag")
        self.assertEqual((got["direction"], got["aspect"]), ("raises", "theft"))


class ModelFallback(unittest.TestCase):
    def test_the_model_is_not_asked_when_the_rules_can_read_the_text(self):
        model = FakeModel(["fire or smoke"])
        self.assertEqual(analyse.report("my phone was stolen", model)["aspect"], "theft")
        self.assertEqual(model.calls, 0)

    def test_it_is_asked_when_they_cannot(self):
        got = analyse.report("a truck hit a scooter", FakeModel(["road accident"]))
        self.assertEqual((got["direction"], got["aspect"], got["source"]), ("raises", "accident_fire", "model"))

    def test_weak_support_is_ignored(self):
        self.assertEqual(analyse.report("hello there", FakeModel())["direction"], "neutral")


class Severity(unittest.TestCase):
    def after(self, text, **kwargs):
        return service.apply_to_reports([report(text, **kwargs)])[0][0].severity

    def test_serious_text_raises_a_vague_report_but_never_to_the_top(self):
        self.assertEqual(self.after("a man with a knife is attacking people", severity=1), 3)  # 2 steps at most
        self.assertEqual(self.after("a man with a knife is attacking people", severity=3), 4)  # never above 4
        self.assertEqual(self.after("a man with a knife is attacking people", severity=5), 5)

    def test_not_in_a_neighbouring_cell(self):
        self.assertEqual(self.after("a man with a knife is attacking people", severity=1, ring=1), 1)

    def test_all_clear_lowers_mild_reports_only(self):
        self.assertEqual(self.after("water has drained, no waterlogging now", severity=3), 1)
        self.assertEqual(self.after("the fire is under control", severity=4), 4)

    def test_unclear_or_missing_text_changes_nothing(self):
        self.assertEqual(self.after("something happened", severity=3), 3)
        self.assertEqual(self.after(None, severity=3), 3)

    def test_copied_wording_counts_once_but_witnesses_remain(self):
        text = "A man is snatching phones near the signal"
        got, _topics = service.apply_to_reports([report(text), report(text), report(text, id="b"), report("ok", id="c")])
        self.assertEqual([r.id for r in got], ["a", "a", "c"])

    def test_topics_come_from_verified_reports_of_this_cell_only(self):
        _r, topics = service.apply_to_reports([
            report("my phone was stolen", id="a"), report("huge fight with knives", id="b", verified=False),
            report("road is flooded here", id="c", ring=1),
        ])
        self.assertEqual(topics, ["theft"])

    def test_off_ignores_the_text(self):
        reports = [report("a man with a knife is attacking people")]
        with mock.patch.dict(os.environ, {"NLP_MODE": "off"}):
            self.assertEqual(service.apply_to_reports(reports), (reports, []))


class Background(unittest.TestCase):
    EVENT = {"title": "Court acquits seven in riot case", "keyword": "riot", "text": "Court acquits seven in riot case"}

    def setUp(self):
        service.reset()
        self.addCleanup(service.reset)
        self.release = threading.Event()
        outer = self

        class Slow(FakeModel):
            def entailment(self, text, statements):
                outer.release.wait(5)
                return [0.0, 0.9, 0.0]  # not happened, background, no hoax

        patchers = [mock.patch.dict(os.environ, {"NLP_MODE": "model"}),
                    mock.patch.object(nli, "available", return_value=True),
                    mock.patch.object(nli, "Nli", Slow), mock.patch.object(service, "_worker", []),
                    mock.patch.object(service, "_queue", service.queue.Queue(maxsize=5))]
        for p in patchers:
            p.start()
            self.addCleanup(p.stop)

    def test_a_request_never_waits_and_an_unjudged_event_is_kept(self):
        self.assertEqual(service.current_events([self.EVENT]), [self.EVENT])
        self.release.set()
        service.wait()
        self.assertEqual(service.current_events([self.EVENT]), [])

    def test_without_the_model_files_news_is_as_before(self):
        with mock.patch.object(nli, "available", return_value=False):
            self.assertIsNone(service.headline_ok(self.EVENT))

    def test_filtered_news_cannot_force_red(self):
        now = datetime.now(timezone.utc)
        events = [{**self.EVENT, "critical": True, "source": s, "published": now,
                   "places": [{"name": "Dadar", "lat": sc.BANDRA[0], "lng": sc.BANDRA[1]}]} for s in ("A", "B")]
        with mock.patch.object(news_service._cache, "get", return_value=(events, "fresh")):
            self.assertTrue(news_service.get_news_status(*sc.BANDRA)["hard_cap"])  # not judged yet: as before
            self.release.set()
            service.wait()
            self.assertFalse(news_service.get_news_status(*sc.BANDRA)["hard_cap"])


class Endpoint(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        calm = dict(test_baseline.Endpoint.CALM)
        for patcher in (mock.patch.object(db, "DB_PATH", os.path.join(self.folder.name, "t.db")),
                        mock.patch.object(main, "refresh_if_old"), mock.patch.object(main.store, "log_features"),
                        mock.patch.object(main, "get_weather", return_value=(10.0, False)),
                        mock.patch.object(main, "get_news_status", return_value=calm)):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self.folder.cleanup)
        self.client = TestClient(main.app)

    def post(self, text):
        one = report(text, severity=1).model_dump(mode="json")
        body = {"lat": sc.QUIET[0], "lng": sc.QUIET[1], "community_reports": [dict(one, id="a") for _ in range(3)]}
        return self.client.post("/score", json=body, headers={"X-API-Key": "test-key"}).json()

    def test_what_a_report_says_changes_the_score_and_is_named(self):
        plain, serious = self.post("something to note"), self.post("a man with a knife is attacking people")
        self.assertGreater(serious["score"], plain["score"])
        self.assertIn("Reports here mention violence", serious["highlights"])
        self.assertNotIn("Reports here mention violence", plain["highlights"])


if __name__ == "__main__":
    unittest.main()
