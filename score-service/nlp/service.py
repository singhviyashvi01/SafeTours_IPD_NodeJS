"""
Connects the text understanding to the score service.

NLP_MODE=model   word rules at once; the language model, in the background, for reports the rules
                 cannot read and to filter news (default; behaves like "rules" if the files are missing)
NLP_MODE=rules   word rules for reports; news matching as before
NLP_MODE=off     report text is ignored; news matching as before

A request never waits for the model. Until it has judged a text, a report keeps what the word rules
said and a headline is treated as before. Only hashes of texts are kept, in memory.

How a report's text may change its severity (1-5), within fixed bounds:
  * it describes something more serious than its category: raised to that topic's level, at most
    2 steps and never above 4. Only for the cell it was reported in.
  * it says things are fine or over: lowered by 2. Never for severity 4 or 5.
Who counts as verified, the 3 witnesses, the 24 hours and the weights are unchanged.
"""

import hashlib
import logging
import os
import queue
import threading
from collections import OrderedDict

from nlp import analyse, nli

log = logging.getLogger("score-service")

MODES = ("model", "rules", "off")
TEXT_LEVEL = {"violence": 4, "accident_fire": 4, "harassment": 3, "theft": 3, "flooding": 3, "crowd": 3}
MAX_STEPS_UP, MAX_LEVEL_FROM_TEXT = 2, 4
ALL_CLEAR_STEPS, NEVER_LOWERED_FROM = 2, 4
COPY_MIN_CHARS = 25  # shorter identical texts ("water logging") can easily be two honest people
TOPIC_WORDS = {
    "violence": "violence", "accident_fire": "a fire or accident", "harassment": "harassment", "theft": "theft",
    "flooding": "flooding", "lighting": "poor lighting", "police": "no police", "transport": "no transport",
    "crowd": "overcrowding",
}

CACHE_SIZE = 5000
_results: OrderedDict = OrderedDict()  # key -> what the model said
_pending: set = set()
_queue: queue.Queue = queue.Queue(maxsize=500)
_lock = threading.Lock()
_worker: list = []


def mode() -> str:
    value = (os.getenv("NLP_MODE") or "model").strip().lower()
    return value if value in MODES else "rules"


def _uses_model() -> bool:
    return mode() == "model" and nli.available()


def _key(*parts) -> str:
    return hashlib.sha1("\x00".join(parts).encode("utf-8")).hexdigest()


def _remember(key: str, value) -> None:
    with _lock:
        _results[key] = value
        _pending.discard(key)
        while len(_results) > CACHE_SIZE:
            _results.popitem(last=False)


def _work(model=None) -> None:
    while True:
        key, task = _queue.get()
        try:
            if model is None:
                model = nli.Nli()
                log.info("language model loaded")
            _remember(key, task(model))
        except Exception:  # never let one bad text, or a missing runtime, stop the worker
            log.exception("text analysis failed")
            with _lock:
                _pending.discard(key)
        finally:
            _queue.task_done()


def _ask(key: str, task):
    """The model's answer for `key` if it has one; otherwise queue the question and return None."""
    with _lock:
        if key in _results:
            return _results[key]
        if key in _pending:
            return None
        _pending.add(key)
        if not _worker:
            _worker.append(threading.Thread(target=_work, name="nlp", daemon=True))
            _worker[0].start()
    try:
        _queue.put_nowait((key, task))
    except queue.Full:
        with _lock:
            _pending.discard(key)
    return None


def warm() -> None:
    """Load the model now, in the background, so that it does not compete with the first request."""
    if _uses_model():
        _ask(_key("warm-up"), lambda model: model.entailment("ready", ["The service is ready."]) is not None)


def reset() -> None:
    with _lock:
        _results.clear()
        _pending.clear()


def wait() -> None:
    """Until everything queued has been judged (used by tests and scripts)."""
    _queue.join()


def read_report(text: str) -> dict:
    found = analyse.report(text)
    if found["direction"] == "neutral" and _uses_model():
        from_model = _ask(_key("report", text), lambda model: analyse.report(text, model))
        found = from_model or found
    return found


def headline_ok(event: dict) -> bool | None:
    """False: the model says this keyword match is not a current event. None: not judged (keep it)."""
    if not _uses_model():
        return None
    title, keyword = event["title"], event["keyword"]
    # judged on the headline, unless the keyword only appears further down
    premise = title if keyword.split()[0] in title.lower() else (event.get("text") or title)[:400]
    return _ask(_key("headline", keyword, premise),
                lambda model: analyse.headline_is_current(premise, keyword, model))


def current_events(events: list) -> list:
    return [event for event in events if headline_ok(event) is not False]


def _severity(report, found: dict) -> int:
    severity = report.severity
    if found["direction"] == "raises" and report.ring == 0:
        level = max((TEXT_LEVEL.get(a, 0) for a in found["aspects"]), default=0)
        level = min(level, severity + MAX_STEPS_UP, MAX_LEVEL_FROM_TEXT)
        return max(severity, level)
    if found["direction"] == "lowers" and severity < NEVER_LOWERED_FROM:
        return max(1, severity - ALL_CLEAR_STEPS)
    return severity


def apply_to_reports(reports: list) -> tuple[list, list]:
    """
    (reports with severity adjusted by their text, topics that verified reports in this cell mention).
    The same wording filed as different incidents counts once: copy-paste must not look like many events.
    """
    if mode() == "off" or not reports:
        return reports, []
    owner_of_text, out, topics = {}, [], []
    for report in reports:
        text = " ".join((report.text or "").split())
        if len(text) >= COPY_MIN_CHARS and report.id is not None:
            if owner_of_text.setdefault(text.lower(), report.id) != report.id:
                continue
        if not text:
            out.append(report)
            continue
        found = read_report(text)
        out.append(report.model_copy(update={"severity": _severity(report, found)}))
        if report.verified and report.ring == 0 and found["direction"] == "raises":
            topics += [TOPIC_WORDS[a] for a in found["aspects"] if a in TOPIC_WORDS and TOPIC_WORDS[a] not in topics]
    return out, topics
