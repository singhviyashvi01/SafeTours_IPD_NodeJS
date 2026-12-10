"""
SafeTours scoring microservice.
Standalone FastAPI service, port 8000. Node's riskEngine.js calls POST /score
over HTTP — no shared code, no shared DB.

Run (PowerShell, from score-service/ with venv active):
    uvicorn main:app --host 0.0.0.0 --port 8000 --reload
"""

import asyncio
from datetime import timezone
from dotenv import load_dotenv
load_dotenv()  # load .env before importing weather_service/news_service
from contextlib import asynccontextmanager
from fastapi import FastAPI, Depends
from auth import verify_api_key
from models import ScoreRequest, ScoreResponse, ScoreBreakdown, BatchRequest, BatchResult, BatchResponse
from score_engine import compute_score, classify_zone
from calendar_service import refresh_if_old
from weather_service import get_weather, weather_area
from news_service import get_news_status, get_news_statuses
from db import init_db

# Tunable — applied to the final aggregate only, never folded into the 7
# weights and never touching crowd_score(), per locked decision.
SOLO_MULTIPLIER = 1.08

@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    refresh_if_old()
    # read the news once at start, so the first real request is not the slow one
    warm_up = asyncio.create_task(asyncio.to_thread(get_news_status))
    yield
    warm_up.cancel()


app = FastAPI(title="SafeTours Score Service", version="1.0.0", lifespan=lifespan)


@app.get("/health")
async def health():
    return {"status": "ok"}


def _build_response(lat, lng, crowd_count, community_reports, solo, weather, news_status, now=None) -> ScoreResponse:
    weather_val, weather_stale = weather
    stale = tuple(
        name for name, is_stale in (("weather", weather_stale), ("news", news_status.get("stale"))) if is_stale
    )

    result = compute_score(
        lat=lat,
        lng=lng,
        crowd_count=crowd_count,
        community_reports=community_reports,
        weather_val=weather_val,
        news_delta=news_status["delta"] if news_status.get("available", True) else None,
        now=now,
        stale=stale,
    )

    final_score, zone, override = result["score"], result["zone"], None
    if solo and final_score is not None:
        final_score = round(min(100.0, final_score * SOLO_MULTIPLIER), 2)
        zone = classify_zone(final_score)

    # A confirmed critical event nearby overrides the weighted result.
    if news_status["hard_cap"]:
        final_score, zone, override = 100.0, "RED", news_status["reason"]

    reasons = result["reasons"]
    if news_status.get("reason"):
        reasons = [news_status["reason"], *reasons]

    return ScoreResponse(
        score=final_score,
        zone=zone,
        breakdown=ScoreBreakdown(**result["breakdown"]),
        fallback=result["fallback"],
        confidence=result["confidence"],
        unavailable=result["unavailable"],
        stale=result["stale"],
        reasons=reasons,
        override=override,
        top_factor=result["top_factor"],
    )


@app.post("/score", response_model=ScoreResponse, dependencies=[Depends(verify_api_key)])
async def score(req: ScoreRequest):
    refresh_if_old()  # festival calendar, in the background
    # weather_service and news_service both do blocking `requests` calls:
    # run them off the event loop, same reasoning as db.py's aiosqlite-only
    # rule (a blocking network call here would stall every other request).
    weather, news_status = await asyncio.gather(
        asyncio.to_thread(get_weather, req.lat, req.lng),
        asyncio.to_thread(get_news_status, req.lat, req.lng),
    )
    return _build_response(
        req.lat, req.lng, req.crowd_count, req.community_reports, req.solo, weather, news_status
    )


@app.post("/score/batch", response_model=BatchResponse, dependencies=[Depends(verify_api_key)])
async def score_batch(req: BatchRequest):
    """Many places in one call: weather is read once per area, the news feeds once."""
    refresh_if_old()
    areas = {}  # weather area -> one point inside it
    area_of = []
    for cell in req.cells:
        area = weather_area(cell.lat, cell.lng)
        areas.setdefault(area, (cell.lat, cell.lng))
        area_of.append(area)

    weather_list, news_list = await asyncio.gather(
        asyncio.gather(*(asyncio.to_thread(get_weather, lat, lng) for lat, lng in areas.values())),
        asyncio.to_thread(get_news_statuses, [(c.lat, c.lng) for c in req.cells]),
    )
    weather_by_area = dict(zip(areas, weather_list))

    at = req.at
    if at is not None and at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)

    def build():
        results = []
        for cell, area, news_status in zip(req.cells, area_of, news_list):
            response = _build_response(
                cell.lat, cell.lng, cell.crowd_count, cell.community_reports, req.solo,
                weather_by_area[area], news_status, now=at,
            )
            results.append(BatchResult(id=cell.id, **response.model_dump()))
        return results

    events = news_list[0].get("events", [])
    return BatchResponse(
        results=await asyncio.to_thread(build),
        news_events=[{k: e[k] for k in ("keyword", "title", "source", "published", "places")} for e in events],
    )
