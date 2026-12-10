"""
The two new scoring functions for the merged 7-factor engine.
Both take LIVE values from Node — no independent computation, no DB reads
for the score itself (per locked decision).
"""

import math
from datetime import datetime, timezone

from calendar_service import festival_multiplier
from time_service import MUMBAI_TZ
from models import CommunityReport

# ---------------------------------------------------------------------------
# crowd_score
# ---------------------------------------------------------------------------
# ASSUMPTION (flag this in your eval notes / confirm with team):
#   crowd_count = live count of app users detected in this hex cell right now.
#   Risk is U-shaped: too empty = isolation risk, too packed = pickpocketing /
#   crowd-crush risk. Middle band is safest.
#   Thresholds are placeholders — tune once you have real usage numbers.

CROWD_LOW = 3          # below this: isolation risk climbs
CROWD_HIGH = 40         # above this: overcrowding risk climbs
CROWD_ISOLATION_CAP = 70.0   # max score contribution from being alone
CROWD_OVERCROWD_CAP = 100.0  # max score contribution from overcrowding


def crowd_score(crowd_count: int, on_date: datetime | None = None) -> float:
    if crowd_count <= 0:
        base = CROWD_ISOLATION_CAP
    elif crowd_count < CROWD_LOW:
        # linear ramp down from isolation cap to near-zero as count approaches CROWD_LOW
        base = CROWD_ISOLATION_CAP * (1 - crowd_count / CROWD_LOW)
    elif crowd_count <= CROWD_HIGH:
        # safe middle band
        base = 10.0
    else:
        # overcrowding ramp — capped
        excess = crowd_count - CROWD_HIGH
        base = min(CROWD_OVERCROWD_CAP, 20.0 + excess * 1.5)

    mult = festival_multiplier(_ist_date(on_date or datetime.now(timezone.utc)))
    return round(min(base * mult, 100.0), 2)


# ---------------------------------------------------------------------------
# community_report_score
# ---------------------------------------------------------------------------
# Gate: verified == True only.
# Guard: MIN_VERIFIED_REPORTS before reports can swing the score hard —
#   protects against one compromised/malicious account spiking a zone.
# Recency: reports decay linearly over RECENCY_WINDOW_HOURS.

MIN_VERIFIED_REPORTS = 3         # below this, contribution is dampened
RECENCY_WINDOW_HOURS = 24.0      # reports older than this contribute ~0
SEVERITY_SCALE = 20.0            # severity(1-5) * this = raw contribution per report
CORROBORATION_SCALE = 300.0      # how slowly further reports push the score towards 100


def _ist_date(moment: datetime):
    """Festival days are Mumbai calendar days. A naive time is treated as UTC."""
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(MUMBAI_TZ).date()


def _recency_weight(ts: datetime, now: datetime) -> float:
    age_hours = max(0.0, (now - ts).total_seconds() / 3600.0)
    if age_hours >= RECENCY_WINDOW_HOURS:
        return 0.0
    return 1.0 - (age_hours / RECENCY_WINDOW_HOURS)


def community_report_score(
    reports: list[CommunityReport],
    now: datetime | None = None,
    on_date: datetime | None = None,
) -> float:
    """
    The strongest report sets the floor; every other report adds corroboration with diminishing effect:

        score = 100 - (100 - strongest) * exp(-sum_of_the_others / CORROBORATION_SCALE)

    So an older report counts less, and adding a report can never lower the score.
    """
    now = now or datetime.now(timezone.utc)

    strengths = []
    for r in reports:
        if not r.verified:
            continue
        ts = r.timestamp if r.timestamp.tzinfo else r.timestamp.replace(tzinfo=timezone.utc)
        w = _recency_weight(ts, now)
        if w > 0:
            strengths.append(r.severity * SEVERITY_SCALE * w)

    if not strengths:
        return 0.0

    strongest = max(strengths)
    others = sum(strengths) - strongest
    raw_score = 100.0 - (100.0 - strongest) * math.exp(-others / CORROBORATION_SCALE)

    # Guard: dampen if under the minimum verified-report count.
    # Below MIN_VERIFIED_REPORTS, scale contribution down proportionally
    # so a single report can never spike a zone to RED on its own.
    count = len(strengths)
    if count < MIN_VERIFIED_REPORTS:
        damping = count / MIN_VERIFIED_REPORTS
        raw_score *= damping

    mult = festival_multiplier(_ist_date(on_date or now))
    return round(min(raw_score * mult, 100.0), 2)
