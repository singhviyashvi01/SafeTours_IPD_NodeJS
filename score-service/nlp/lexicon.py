"""
Word rules for English, Hinglish, Hindi and Marathi. They answer at once, need no model, and cover the
mixed-language text the model reads poorly.

The idea is that negation means opposite things for two kinds of words:
  a HAZARD     (water, thief, fight)    present -> raises risk,  "no ..." or "... is over" -> lowers it
  a PROTECTION (police, light, autos)   present -> lowers risk,  "no ..." or "... is broken" -> raises it
"""

import re

HAZARDS = {
    "theft": r"stol\w+|steal\w*|theft|thief|thieves|snatch\w*|pick\s?pocket\w*|robb\w+|loot\w*|burgl\w+|"
             r"chori|chor\b|chheen\w*|चोर\w*|छीन\w*|हिसकाव\w*",
    "harassment": r"harass\w*|catcall\w*|eve[- ]?teas\w*|teas(?:ed|ing)|grop\w+|molest\w*|stalk\w*|follow(?:ed|ing)|"
                  r"passing comments|chhed\w*|ched\s?chad|peecha|pareshan|परेशान|छेड\w*|छेड़\w*|पीछा",
    "violence": r"fight\w*|beat(?:en|ing)?\b|attack\w*|knife|knives|sword|gun\b|weapon\w*|assault\w*|stab\w*|"
                r"maar\s?peet|marpeet|jhagda|chaku|hamla|मारपीट|झगड़\w*|चाकू|हमला|मारामारी|भांडण",
    "flooding": r"water\s?logg\w*|flood\w*|submerg\w*|knee[- ]deep|waist[- ]deep|open manhole|"
                r"paani bhar\w*|pani bhar\w*|पानी भर\w*|पाणी साच\w*|पाणी भर\w*|पूर\b",
    "crowd": r"crush\b|stampede|over\s?crowd\w*|crowded|huge crowd|packed|pushing|bheed|भीड़|भीड|गर्दी",
    "accident_fire": r"fire\b|flames?|smoke|blast|explosion|accident|collision|crash\w*|"
                     r"aag\b|dhua\w*|takkar|hadsa|आग\b|धुआं|हादसा|दुर्घटना|अपघात|धूर",
    "other": r"stray dogs?|suspicious|loiter\w*|unconscious|collapsed|not responding|bleeding|injured|"
             r"behosh|ghayal|बेहोश|घायल|जखमी",
}
PROTECTIONS = {
    "police": r"police|cops?\b|constables?|patrol\w*|chowki|पुलिस|पोलीस",
    "lighting": r"(?:street\s?)?lights?\b|streetlights?|lamps?\b|lamp posts?|bijli|batti|दिवे|दिवा|बत्ती|लाइट",
    "transport": r"autos?\b|rickshaws?|taxis?\b|cabs?\b|bus(?:es)?\b|trains?\b|metro|vehicles?|gaadi|गाड़ी|ऑटो|रिक्शा|रिक्षा|बस\b",
}
DARKNESS = r"dark\w*|pitch black|andhera|andheri raat|अंधेरा|अँधेरा|अंधार"

NEGATE_BEFORE = r"\b(?:no|not|never|without|nobody|none|zero)\b"
NEGATE_AFTER = r"\b(?:nahi|nahin|nhi|na)\b|नहीं|नाही|नसत\w*"
BROKEN = r"\boff\b|not work\w*|broken|damaged|out of order|unavailable|not available|refus\w+|cancel\w*|" \
         r"locked|missing|shut\b|kharab|band\b|bandh\b|बंद|खराब|मिलत[ाी] नहीं|नहीं मिलत\w*|मिळत नाही"
WORKING = r"repaired|fixed|restored|installed|working|\bon\b|available|running|present|opened|plenty|" \
          r"theek|thik|chalu|aa ga\w+|ठीक|चालू|सुरू|आ गई|आ गए|आले आहेत"
RESOLVED = r"\bover\b|cleared|gone down|drained|receded|put out|extinguished|resolved|solved|under control|" \
           r"have left|has left|utar (?:ga\w+)|khatam|kam ho ga\w+|उतर गया|खत्म|ओसरले"
ALL_CLEAR = r"felt (?:very |completely |totally )?safe|(?:it is|its|feels) safe|safe jagah|no (?:trouble|problem|issue)|" \
            r"nobody bothered|no one bothered|sab (?:theek|thik)|koi (?:dikkat|problem) nahi|सब ठीक|सर्व ठीक"

_CLAUSES = r"[.;!?।]|,|\bbut\b|\bhowever\b|\blekin\b|लेकिन|पण\b"
_BEFORE_CHARS, _AFTER_CHARS = 22, 24


def _negated(clause: str, start: int, end: int) -> bool:
    return bool(re.search(NEGATE_BEFORE, clause[max(0, start - _BEFORE_CHARS):start])
                or re.search(NEGATE_AFTER, clause[end:end + _AFTER_CHARS]))


def read(text: str) -> dict:
    """{(aspect, direction)} found in the text, direction being "raises" or "lowers"."""
    found = {}
    lowered = (text or "").lower()
    for clause in re.split(_CLAUSES, lowered):
        if not clause.strip():
            continue
        broken, working = re.search(BROKEN, clause), re.search(WORKING, clause)
        resolved = re.search(RESOLVED, clause)
        for aspect, pattern in HAZARDS.items():
            hit = re.search(rf"(?<!\w)(?:{pattern})", clause)
            if hit:
                gone = resolved or _negated(clause, hit.start(), hit.end())
                found[(aspect, "lowers" if gone else "raises")] = True
        for aspect, pattern in PROTECTIONS.items():
            hit = re.search(rf"(?<!\w)(?:{pattern})", clause)
            if not hit:
                continue
            if broken or _negated(clause, hit.start(), hit.end()):
                found[(aspect, "raises")] = True
            elif working:
                found[(aspect, "lowers")] = True
        dark = re.search(DARKNESS, clause)
        if dark:
            found[("lighting", "lowers" if resolved or _negated(clause, dark.start(), dark.end()) else "raises")] = True
    if re.search(ALL_CLEAR, lowered):
        found[("other", "lowers")] = True
    return found
