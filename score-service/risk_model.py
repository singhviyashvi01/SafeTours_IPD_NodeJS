"""
The learned part of the risk engine: gradient-boosted trees (LightGBM) trained on "which is more dangerous,
A or B?" answers. This file only loads and applies the model; ml/train.py builds it.

  * Every feature is constrained to be monotonic: more danger can never lower the score.
  * Several models are trained on different samples of raters. Their mean is the score; how much they
    disagree is the model's uncertainty and raises the alert score.
  * The raw model output is placed on the 0-100 scale by cut points fitted from zone ratings.
  * Per-feature contributions (TreeSHAP) give the reasons.
  * A crowd that is unknown, or only guessed from the surroundings, is not taken at face value: the
    model's answer is averaged over the crowd levels seen in training, in proportion to the doubt.

RISK_MODEL=rules switches the model off and uses the hand-set combination in score_engine.
If the model files or LightGBM are missing, the same fallback happens by itself.
"""

import json
import logging
import math
import os

log = logging.getLogger("score-service")

MODEL_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ml", "model")

# all of them mean "more is more dangerous"; solo travel is left to the service's own multiplier
FEATURES = ["crime", "time", "community_reports", "crowd", "infra", "weather", "news",
            "night", "isolation", "far_police", "far_hospital", "festival"]
FACTORS = FEATURES[:7]  # these arrive on a 0-100 scale
REASONS = {
    "crime": "Crime level of the area", "time": "Time of day", "community_reports": "Community reports",
    "crowd": "Crowd conditions", "infra": "Far from police and hospitals", "weather": "Bad weather",
    "news": "News events", "night": "Late at night", "isolation": "Few people around",
    "far_police": "Far from a police station", "far_hospital": "Far from a hospital", "festival": "Festival day",
}
CROWD_COLUMNS = [FEATURES.index("crowd"), FEATURES.index("isolation")]
REASON_MIN_CONTRIBUTION = 0.25  # in model units (log-odds): smaller pushes are not worth naming


def vector(values: dict) -> list:
    """Model input from the engine's values. Missing stays missing (NaN), never zero."""
    out = []
    for name in FEATURES:
        v = values.get(name)
        out.append(math.nan if v is None else v / 100.0 if name in FACTORS else float(v))
    return out


class Model:
    def __init__(self, folder: str):
        import lightgbm
        import numpy

        self._np = numpy
        with open(os.path.join(folder, "meta.json"), encoding="utf-8") as f:
            self.meta = json.load(f)
        if self.meta["features"] != FEATURES:
            raise ValueError("model was trained on different features: run ml/train.py again")
        self._boosters = [lightgbm.Booster(model_file=os.path.join(folder, name)) for name in self.meta["boosters"]]

    def _scale(self, raw):
        return self._np.interp(raw, self.meta["calibration"]["raw"], self.meta["calibration"]["score"])

    def _raw(self, x, trust):
        """Raw output per booster. Doubtful crowd values are partly replaced by typical ones (monotonic
        stays monotonic: it is a weighted mean of monotonic outputs)."""
        np = self._np
        raws = np.stack([b.predict(x, raw_score=True) for b in self._boosters])
        doubtful = np.flatnonzero(trust < 1)
        if doubtful.size:
            reference = np.array(self.meta["crowd_reference"], dtype=float)
            expanded = np.repeat(x[doubtful], len(reference), axis=0)
            expanded[:, CROWD_COLUMNS] = np.tile(reference, (doubtful.size, 1))
            typical = np.stack([b.predict(expanded, raw_score=True).reshape(doubtful.size, -1).mean(axis=1)
                                for b in self._boosters])
            weight = trust[doubtful]
            raws[:, doubtful] = weight * raws[:, doubtful] + (1 - weight) * typical
        return raws

    def predict(self, rows: list, explain: bool = True, trust: list | None = None) -> list:
        """
        One {score, upper, reasons} per row of vector(). One call for many rows is much faster.
        `trust` (0-1 per row) says how reliable the crowd values are; missing values count as 0.
        """
        np = self._np
        if not rows:
            return []
        x = np.array(rows, dtype=float)
        trust = np.ones(len(x)) if trust is None else np.array(trust, dtype=float)
        trust[np.isnan(x[:, CROWD_COLUMNS]).all(axis=1)] = 0.0
        raws = self._raw(x, trust)
        mean, spread = raws.mean(axis=0), raws.std(axis=0)
        scores, uppers = self._scale(mean), self._scale(mean + spread)

        reasons = [[] for _ in rows]
        if explain:
            shares = sum(b.predict(x, pred_contrib=True) for b in self._boosters)[:, :-1] / len(self._boosters)
            for i, row in enumerate(shares):
                for j in np.argsort(-row)[:3]:
                    value = x[i, j]
                    # only name things that are actually present
                    guessed = j in CROWD_COLUMNS and trust[i] < 1
                    if row[j] >= REASON_MIN_CONTRIBUTION and not np.isnan(value) and value >= 0.3 and not guessed:
                        reasons[i].append(REASONS[FEATURES[j]])
                if REASONS["night"] in reasons[i] and REASONS["time"] in reasons[i]:
                    reasons[i].remove(REASONS["time"])  # the same thing said twice
        return [{"score": float(s), "upper": float(u), "reasons": r} for s, u, r in zip(scores, uppers, reasons)]


def load(folder: str = MODEL_DIR):
    """The model, or None (with a warning) when it cannot be used."""
    if (os.getenv("RISK_MODEL") or "gbm").strip().lower() == "rules":
        return None
    try:
        return Model(folder)
    except Exception as error:  # missing package or files: the rules still work
        log.warning("learned model not available, using the hand-set rules: %s", error)
        return None


_current: list = []


def current():
    """The model of this process, loaded once."""
    if not _current:
        _current.append(load())
    return _current[0]
