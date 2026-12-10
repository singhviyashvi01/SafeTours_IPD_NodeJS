"""
What does a report say (which topic, does it raise or lower the risk), and is a headline about
something happening now? Pure functions; `model` is an nlp.nli.Nli or None (word rules only).

Reports: the word rules answer first. Only when they find nothing is the model asked: each statement
below carries a topic and a direction, and the model says how strongly the text supports each one. On
short reports the model alone is much weaker than the rules, and it can see violence in gibberish, so
its answer needs very strong support.

Headlines: the model may only REMOVE a keyword match (court case, hoax, figure of speech, old event).
It never creates an event, and the rules about publishers and distance are untouched.
"""

from nlp import lexicon

STATEMENTS = [
    ("transport", "raises", "Autos, taxis, buses or trains are not available."),
    ("transport", "lowers", "Autos, taxis, buses or trains are easily available."),
    ("lighting", "raises", "It is dark because the lights are not working."),
    ("lighting", "lowers", "The street lights are working well."),
    ("police", "raises", "The police are missing or not helping."),
    ("police", "lowers", "The police are here."),
    ("harassment", "raises", "Someone is being harassed, teased, touched or followed."),
    ("theft", "raises", "Something was stolen or snatched."),
    ("violence", "raises", "People are fighting, attacking or carrying a weapon."),
    ("violence", "lowers", "The fight is over."),
    ("flooding", "raises", "Water has collected on the road."),
    ("flooding", "lowers", "The water has drained away."),
    ("crowd", "raises", "The place is dangerously crowded."),
    ("crowd", "lowers", "The place is not crowded."),
    ("accident_fire", "raises", "There is a fire or smoke."),
    ("accident_fire", "raises", "There has been a road accident."),
    ("accident_fire", "lowers", "The fire has been put out."),
    ("other", "raises", "Someone is injured, ill or unconscious."),
    ("other", "raises", "Animals or strangers are making people feel unsafe."),
    ("other", "lowers", "The writer felt safe and had no trouble."),
]

MODEL_ALONE_MIN = 0.93  # support needed when only the model has something to say
RULE_STRENGTH = 0.8  # confidence of a word-rule match
# when a text matches several topics, the more serious one names it
PRIORITY = ["violence", "accident_fire", "harassment", "theft", "flooding", "lighting", "police", "transport", "crowd", "other"]


def report(text: str, model=None) -> dict:
    """{direction: raises|lowers|neutral, aspect, confidence, aspects: [raising topics], source}."""
    evidence = {key: RULE_STRENGTH for key in lexicon.read(text)}
    source = "rules"
    if not evidence and model is not None and (text or "").strip():
        support = model.entailment(text, [s for _a, _d, s in STATEMENTS])
        for (aspect, direction, _s), p in zip(STATEMENTS, support):
            if p >= MODEL_ALONE_MIN:
                evidence[(aspect, direction)] = max(float(p), evidence.get((aspect, direction), 0.0))
        source = "model"

    if not evidence:
        return {"direction": "neutral", "aspect": "other", "confidence": 0.0, "aspects": [], "source": source}
    # a danger mentioned anywhere outweighs reassurance elsewhere in the same text; with the model alone
    # both can be claimed, and then the better supported one wins
    raising = [key for key in evidence if key[1] == "raises"]
    pool = raising if source == "rules" and raising else list(evidence)
    aspect, direction = max(pool, key=lambda k: (round(evidence[k], 2), -PRIORITY.index(k[0])))
    aspects = sorted({a for a, d in raising}, key=PRIORITY.index) if direction == "raises" else []
    return {"direction": direction, "aspect": aspect, "confidence": round(evidence[(aspect, direction)], 3),
            "aspects": aspects, "source": source}


# --- headlines ----------------------------------------------------------------
EVENT_WORDS = {
    "riot": "riot", "flood": "flood", "landslide": "landslide", "stampede": "stampede",
    "explosion": "explosion", "terrorist": "terrorist attack", "bomb": "bomb blast", "shooting": "gun attack",
    "cyclone": "cyclone", "tsunami": "tsunami", "earthquake": "earthquake", "protest": "protest",
    "fire": "fire", "accident": "accident", "traffic block": "traffic jam", "waterlogging": "waterlogging",
    "strike": "strike", "road closed": "road closure",
}
HAPPENED_MIN = 0.25  # less support than this for "it happened": not an event
BACKGROUND_MAX = 0.3  # court case, report, plan, warning or old event
HOAX_MAX = 0.5


def headline_is_current(title: str, keyword: str, model) -> bool:
    happened, background, hoax = model.entailment(title, [
        f"A {EVENT_WORDS.get(keyword, keyword)} has happened or is happening.",
        "This is about a court case, a report, a plan, a warning or an old event.",
        "This is a hoax or nothing was found.",
    ])
    return bool(happened >= HAPPENED_MIN and background < BACKGROUND_MAX and hoax < HOAX_MAX)
