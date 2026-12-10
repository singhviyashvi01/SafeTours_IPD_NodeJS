"""
Small thread-safe cache for external feeds (weather, news).

get() returns (value, state):
  "fresh"   loaded within ttl_seconds
  "stale"   the reload failed, but the last good value is younger than max_stale_seconds
  "missing" no usable value; value is None

A failed load is not retried for RETRY_SECONDS, so a dead API is not hit on every request.
"""

import logging
import threading
import time

RETRY_SECONDS = 60

log = logging.getLogger("score-service")


class FeedCache:
    def __init__(self, name: str, ttl_seconds: int, max_stale_seconds: int, clock=time.monotonic):
        self.name = name
        self.ttl = ttl_seconds
        self.max_stale = max_stale_seconds
        self.clock = clock
        self._entries = {}  # key -> {"value", "at", "failed_at", "lock"}
        self._guard = threading.Lock()

    def clear(self) -> None:
        with self._guard:
            self._entries.clear()

    def get(self, key, loader):
        with self._guard:
            entry = self._entries.setdefault(
                key, {"value": None, "at": None, "failed_at": None, "lock": threading.Lock()}
            )
        with entry["lock"]:  # one load per key at a time; other callers wait for its result
            now = self.clock()
            if entry["at"] is not None and now - entry["at"] < self.ttl:
                return entry["value"], "fresh"
            if entry["failed_at"] is None or now - entry["failed_at"] >= RETRY_SECONDS:
                try:
                    entry["value"] = loader()
                    entry["at"], entry["failed_at"] = self.clock(), None
                    return entry["value"], "fresh"
                except Exception as e:  # any feed failure degrades, it never breaks a score
                    entry["failed_at"] = now
                    # the exception text can contain the request URL with its API key: log the type only
                    log.warning("%s feed failed: %s", self.name, type(e).__name__)
            if entry["at"] is not None and now - entry["at"] < self.max_stale:
                return entry["value"], "stale"
            return None, "missing"
