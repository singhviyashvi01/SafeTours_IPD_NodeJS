"""
SafeTours scoring microservice.
Standalone FastAPI service, port 8000. Node's riskEngine.js calls POST /score
over HTTP — no shared code, no shared DB.

Run (PowerShell, from score-service/ with venv active):
    uvicorn main:app --host 0.0.0.0 --port 8000 --reload
"""

import asyncio
from dotenv import load_dotenv
load_dotenv()  # load .env before importing weather_service/news_service
from contextlib import asynccontextmanager
from fastapi import FastAPI, Depends
from auth import verify_api_key
from models import ScoreRequest, ScoreResponse, ScoreBreakdown
from score_engine import compute_score, classify_zone
from calendar_service import refresh_if_old
from weather_service import get_weather
from news_service import get_news_status
from db import init_db

# Tunable — applied to the final aggregate only, never folded into the 7
# weights and never touching crowd_score(), per locked decision.
SOLO_MULTIPLIER = 1.08

@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    refresh_if_old()
    yield


app = FastAPI(title="SafeTours Score Service", version="1.0.0", lifespan=lifespan)


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/score", response_model=ScoreResponse, dependencies=[Depends(verify_api_key)])
async def score(req: ScoreRequest):
    refresh_if_old()  # festival calendar, in the background
    # weather_service and news_service both do blocking `requests` calls:
    # run them off the event loop, same reasoning as db.py's aiosqlite-only
    # rule (a blocking network call here would stall every other request).
    (weather_val, weather_stale), news_status = await asyncio.gather(
        asyncio.to_thread(get_weather, req.lat, req.lng),
        asyncio.to_thread(get_news_status, req.lat, req.lng),
    )
    stale = tuple(
        name for name, is_stale in (("weather", weather_stale), ("news", news_status.get("stale"))) if is_stale
    )

    result = compute_score(
        lat=req.lat,
        lng=req.lng,
        crowd_count=req.crowd_count,
        community_reports=req.community_reports,
        weather_val=weather_val,
        news_delta=news_status["delta"] if news_status.get("available", True) else None,
        stale=stale,
    )

    final_score, zone, override = result["score"], result["zone"], None
    if req.solo and final_score is not None:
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
    )
