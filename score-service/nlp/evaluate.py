"""
Scores the report and headline understanding on the labelled sets.

    .venv\\Scripts\\python -m nlp.evaluate          # the test sets
    .venv\\Scripts\\python -m nlp.evaluate dev      # the sets used while designing

Add your own rows to nlp/data/*.tsv (tab separated) and run it again. Rows written by someone who has
not seen the word rules give the most honest number.
"""

import csv
import json
import os
import sys

import news_rules
from nlp import analyse, lexicon, nli

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")


def rows(name: str) -> list:
    with open(os.path.join(DATA, name), encoding="utf-8") as f:
        return list(csv.DictReader(f, delimiter="\t", quoting=csv.QUOTE_NONE))


class Remember:
    """The model with answers kept, so that scoring three variants costs one pass."""

    def __init__(self, model):
        self.model, self.seen = model, {}

    def entailment(self, text, statements):
        key = (text, tuple(statements))
        if key not in self.seen:
            self.seen[key] = self.model.entailment(text, statements)
        return self.seen[key]


def score_reports(data: list, model, use_rules: bool = True) -> dict:
    keep = lexicon.read
    if not use_rules:
        lexicon.read = lambda text: {}
    try:
        got = [analyse.report(r["text"], model) for r in data]
    finally:
        lexicon.read = keep
    pairs = list(zip(got, data))
    out = {
        "direction": sum(g["direction"] == r["direction"] for g, r in pairs) / len(pairs),
        "topic": sum(g["aspect"] == r["aspect"] for g, r in pairs) / len(pairs),
        # the two mistakes that matter for safety
        "danger_read_as_safe": sum(g["direction"] == "lowers" and r["direction"] == "raises" for g, r in pairs),
        "harmless_read_as_danger": sum(g["direction"] == "raises" and r["direction"] != "raises" for g, r in pairs),
    }
    for language in sorted({r["language"] for r in data}):
        chosen = [(g, r) for g, r in pairs if r["language"] == language]
        out[f"direction_{language}"] = f"{sum(g['direction'] == r['direction'] for g, r in chosen)}/{len(chosen)}"
    return out


def score_headlines(data: list, model) -> dict:
    matched = [r["keyword"] in news_rules.matched_keywords(r["headline"], r["headline"]) for r in data]
    kept = matched if model is None else [
        m and analyse.headline_is_current(r["headline"], r["keyword"], model) for m, r in zip(matched, data)]
    real = [r["current"] == "1" for r in data]
    return {
        "real_events_kept": f"{sum(k and t for k, t in zip(kept, real))}/{sum(real)}",
        "false_alarms": f"{sum(k and not t for k, t in zip(kept, real))}/{len(real) - sum(real)}",
    }


def main():
    which = sys.argv[1] if len(sys.argv) > 1 else "test"
    model = Remember(nli.Nli()) if nli.available() else None
    if model is None:
        print("Model files are missing (nlp/download_model.py): only the rules are scored.")
    reports, headlines = rows(f"reports_{which}.tsv"), rows(f"headlines_{which}.tsv")
    result = {"set": which, "reports": len(reports), "headlines": len(headlines),
              "report_rules": score_reports(reports, None), "news_keyword_rules": score_headlines(headlines, None)}
    if model is not None:
        result["report_model_only"] = score_reports(reports, model, use_rules=False)
        result["report_rules_then_model"] = score_reports(reports, model)
        result["news_rules_then_model"] = score_headlines(headlines, model)
    print(json.dumps(result, indent=2, ensure_ascii=False))
    with open(os.path.join(DATA, f"results_{which}.json"), "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2, ensure_ascii=False)


if __name__ == "__main__":
    main()
