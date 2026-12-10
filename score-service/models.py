"""
Pydantic models for the SafeTours scoring microservice.

CHANGE LOG (Phase 2): the Node backend now calls this service.
  - `crowd_count` is optional: leave it out when there is too little data (the factor is then unavailable).
  - A community report may carry `id`, `category` and `text` (not scored yet; Phase 4 reads them).
  - New POST /score/batch scores many places in one call. The response gained `top_factor`.

CHANGE LOG (Phase 4): report text is read (nlp/).
  - A community report may carry `ring`, so text never raises a report from a neighbouring cell.

CHANGE LOG (Phase 3): one new engine in score_engine.py.
  - A batch cell may carry `activity` (0-1, how busy the places around usually are).
  - The response gained `model`, `highlights` and `alert_score`.
  - New POST /crowd/observations feeds the crowd seasonality model.

CHANGE LOG (Phase 1): response only. `score` and breakdown values may be null when there is no data,
`zone` may be "UNKNOWN", and `confidence`, `unavailable`, `stale`, `reasons`, `override` were added.
The request is unchanged.
Contract locked with Node team — do not change field names without
updating node_changes_log.md and telling the Node teammate.

CHANGE LOG: added `solo` to ScoreRequest (needed for the solo-traveller
final multiplier in main.py, per locked decision). This is a new field,
not a rename — should be low-risk for Node, but still log it and flag it
to your Node teammate before the eval so their payload includes it.
"""

from datetime import datetime
from typing import Optional
from pydantic import BaseModel, Field, field_validator


class CommunityReport(BaseModel):
    """One user-submitted danger report, as sent by Node."""
    severity: int = Field(..., ge=1, le=5, description="1 (minor) to 5 (severe)")
    timestamp: datetime = Field(..., description="ISO 8601, when the report was filed")
    verified: bool = Field(..., description="Node's verification flag — we trust this, no re-auth here")
    id: Optional[str] = Field(None, max_length=64)
    category: Optional[str] = Field(None, max_length=64)
    text: Optional[str] = Field(None, max_length=1000)
    ring: int = Field(0, ge=0, description="0 = reported in this cell, 1+ = that many cells away")

    @field_validator("timestamp")
    @classmethod
    def timestamp_not_future(cls, v: datetime) -> datetime:
        # allow small clock drift between services, reject anything wildly in the future
        now = datetime.now(v.tzinfo) if v.tzinfo else datetime.utcnow()
        if v > now.replace(microsecond=0) and (v - now).total_seconds() > 300:
            raise ValueError("report timestamp is in the future")
        return v


class ScoreRequest(BaseModel):
    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)
    crowd_count: Optional[int] = Field(None, ge=0, description="live count of app users in this hex cell; omit if unknown")
    community_reports: list[CommunityReport] = Field(default_factory=list)
    solo: bool = Field(
        False,
        description="True if the traveller is alone. Applies SOLO_MULTIPLIER to the "
                     "final aggregate score in main.py — not folded into the 7 weights.",
    )


class ScoreBreakdown(BaseModel):
    crime: Optional[float]
    time: float
    community_reports: float
    crowd: Optional[float]
    infra: Optional[float]
    weather: Optional[float]
    news: Optional[float]


class ScoreResponse(BaseModel):
    score: Optional[float] = Field(..., description="0-100, null when zone is UNKNOWN")
    zone: str = Field(..., description="GREEN, YELLOW, ORANGE, RED, or UNKNOWN (never treat as safe)")
    breakdown: ScoreBreakdown
    fallback: bool
    confidence: float = Field(..., description="share of the total weight backed by data, 0-1")
    unavailable: list[str]
    stale: list[str]
    reasons: list[str]
    override: Optional[str] = Field(None, description="set when a confirmed critical event forced RED")
    top_factor: Optional[str] = Field(None, description="factor with the largest weighted contribution")
    model: Optional[str] = Field(None, description="what combined the factors: gbm (learned) or rules; null if UNKNOWN")
    highlights: list[str] = Field(default_factory=list, description="events and combinations that raised the score")
    alert_score: Optional[float] = Field(None, description="score used for alerts, higher when data is thin")


MAX_BATCH_CELLS = 3000


class BatchCell(BaseModel):
    id: str = Field(..., max_length=32, description="echoed back, Node sends the H3 index")
    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)
    crowd_count: Optional[int] = Field(None, ge=0)
    community_reports: list[CommunityReport] = Field(default_factory=list)
    activity: Optional[float] = Field(None, ge=0, le=1)


class ObservationRequest(BaseModel):
    """App users per hex at one moment. Hexes not listed had none."""
    at: datetime
    total: int = Field(..., ge=0, description="all active users, also outside the listed hexes")
    counts: dict[str, int] = Field(default_factory=dict, max_length=20000)


class BatchRequest(BaseModel):
    cells: list[BatchCell] = Field(..., min_length=1, max_length=MAX_BATCH_CELLS)
    solo: bool = False
    at: Optional[datetime] = Field(None, description="time to score for (replayed GPS readings); default now")


class BatchResult(ScoreResponse):
    id: str


class NewsEvent(BaseModel):
    keyword: str
    title: str
    source: str
    published: Optional[datetime]
    places: list[dict]


class BatchResponse(BaseModel):
    results: list[BatchResult]
    news_events: list[NewsEvent]