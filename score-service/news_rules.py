"""
How a headline is matched to an event keyword.

The keywords are the same ones as before (news_service.CRITICAL_KEYWORDS and NON_CRITICAL_KEYWORDS).
What changed is the matching: whole phrases with exclusions and a negation check, not substrings,
so "Bombay" is not a bomb and "ceasefire" is not a fire. The approach and most patterns follow
backend/src/config/news.config.js.
"""

import re


def _rx(*patterns):
    return [re.compile(p, re.IGNORECASE) for p in patterns]


# Not a live event: drills, films, court and compensation stories (checked against the title).
NON_EVENT = re.compile(
    r"\b(drill|mock|rehearsal|simulation|anniversary|documentary|movie|film|web series|trailer|compensation"
    r"|tribunal|liable|verdict|sentenced|convicted|acquitted|bail|chargesheet)\b",
    re.IGNORECASE,
)
# A match is ignored if one of these appears just before it.
NEGATION = re.compile(
    r"\b(no|not|without|averted|avoid(s|ed)?|prevent(s|ed)?|denies|denied|rules? out|false|fake|rumou?rs?|hoax)\b",
    re.IGNORECASE,
)
NEGATION_WINDOW = 35

_CITY_WIDE_EXCLUDE = (
    r"\b(unlikely|no threat|weaken(s|ed|ing)?|mov(es|ed|ing) away|not expected|relief|donat\w*|victims of"
    r"|preparedness|warning system|lessons)\b"
)

# keyword: (patterns that count, patterns that rule the keyword out for the whole article)
RULES = {
    # critical
    "riot": (_rx(r"\briot(s|ing|ers)?\b"), _rx(r"\briot of colou?rs?\b")),
    "flood": (_rx(r"\b(flash )?flood(s|ed|ing)?\b", r"\binundat(ed|ion)\b"), _rx(r"\bflood(s|ed|ing)? (of|with|by)\b", r"\bto flood\b")),
    "landslide": (_rx(r"\blandslides?\b", r"\bmudslide\b"), _rx(r"\blandslide (victory|win|wins|majority|defeat|loss|mandate)\b")),
    "stampede": (_rx(r"\bstampede\b"), []),
    "explosion": (_rx(r"\bexplosions?\b", r"\b(cylinder|bomb) blasts?\b"), []),
    "terrorist": (_rx(r"\bterrorists?\b", r"\bterror attack\b"), []),
    "bomb": (_rx(r"\bbombs?\b"), _rx(r"\bhoax\b", r"\bbox office\b")),
    "shooting": (_rx(r"\bshot dead\b", r"\bopen(s|ed)? fire\b", r"\bgunfire\b", r"\bshoot-?out\b", r"\bshooting incident\b"), []),
    "cyclone": (_rx(r"\bcyclone\b"), _rx(_CITY_WIDE_EXCLUDE)),
    "tsunami": (_rx(r"\btsunami\b"), _rx(_CITY_WIDE_EXCLUDE, r"\btsunami of\b")),
    "earthquake": (_rx(r"\bearthquake\b", r"\btremors? (felt|jolt\w*|hit\w*)\b"), _rx(_CITY_WIDE_EXCLUDE)),
    # non-critical
    "protest": (_rx(r"\bprotest(s|ed|ers|ing)?\b", r"\bmorcha\b", r"\brasta roko\b"), []),
    "fire": (
        _rx(
            r"\b(caught|catches|catching) fire\b",
            r"\bfire (broke|breaks) out\b",
            r"\b(fire|blaze) (erupt\w*|engulf\w*|ravag\w*|gut\w*)",
            r"\b(massive|major|huge|big|level[- ]?\d) (fire|blaze)\b",
            r"\bfire (brigade|tenders?)\b",
            r"^fire (breaks?|erupts?|guts?|kills?|injures?|damages?|ravages?|engulfs?|destroys?)\b",
            r"(?<!\bon )\bfire (at|in|near|on)\b",  # not "set her on fire in ..."
            r"\b(bus|vehicle|car|train|shop|building)(es|s)? (was |were )?set on fire\b",
            r"\bblaze\b",
            r"\b(building|shop|factory|godown|slum|hotel|mall|chawl|market|warehouse|vehicle|bus|car|restaurant|hospital) fire\b",
        ),
        _rx(r"\bunder fire\b", r"\bopen(s|ed)? fire\b", r"\bfire (sale|up|power|safety|drill)\b", r"\bfire in the (belly|hole)\b"),
    ),
    "accident": (
        _rx(
            r"\b(road|car|bus|truck|bike|taxi|auto|rickshaw|train|vehicle|highway|expressway) (accident|crash|collision|mishap)\b",
            r"\b(accident|crash|collision|mishap) (involving|between|on|at|near|claims|kills|leaves)\b",
            r"\bhit[- ]and[- ]run\b",
            r"^(accident|crash|collision)\b",
            r"\bderailment\b",
            r"\b(train|coach|wagon|rake|bogie|engine)(es|s)?( [\w-]+){0,3} derail(s|ed)?\b",  # not "commute derailed"
        ),
        _rx(r"\b(market|stock|stocks|share|shares|sensex|nifty) crash", r"\bcrash (course|diet|pad)\b"),
    ),
    "traffic block": (_rx(r"\btraffic (blocks?|jams?|snarls?)\b", r"\bblock(s|ed|ing)? (the )?(road|highway|traffic)\b"), []),
    "waterlogging": (_rx(r"\bwater[- ]?logg(ed|ing)\b"), []),
    "strike": (
        _rx(r"\bon strike\b", r"\bstrike (call|by)\b", r"\b(auto|taxi|bus|transport|rail|doctors'?|workers'?|union) strike\b"),
        _rx(r"\b(air|surgical) strike\b"),
    ),
    "road closed": (_rx(r"\broads? (closed|closure|shut)\b", r"\bclosed (to|for) traffic\b"), []),
}


def matched_keywords(title: str, text: str) -> list:
    """Every keyword that genuinely occurs in the article, in the order of RULES."""
    if NON_EVENT.search(title):
        return []
    found = []
    for keyword, (patterns, excludes) in RULES.items():
        if any(x.search(text) for x in excludes):
            continue
        for pattern in patterns:
            if any(
                not NEGATION.search(text[max(0, m.start() - NEGATION_WINDOW):m.start()])
                for m in pattern.finditer(text)
            ):
                found.append(keyword)
                break
    return found
