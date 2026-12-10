"""
SafeTours scoring microservice.
Standalone FastAPI service, port 8000. Node's riskEngine.js calls POST /score
over HTTP — no shared code, no shared DB.

Run (PowerShell, from score-service/ with venv active):
    uvicorn main:app --host 0.0.0.0 --port 8000 --reload
"""

import asyncio
import logging
import os
from datetime import datetime, timezone
from dotenv import load_dotenv
load_dotenv()  # load .env before importing weather_service/news_service
from contextlib import asynccontextmanager
import h3
from fastapi import BackgroundTasks, FastAPI, Depends
from auth import verify_api_key
from models import ScoreRequest, ScoreResponse, ScoreBreakdown, BatchRequest, BatchResult, BatchResponse, ObservationRequest
import engine_v2
import store
from hex_data import H3_RESOLUTION
from score_engine import compute_score, classify_zone
from calendar_service import refresh_if_old
from weather_service import get_weather, weather_area
from news_service import get_news_status, get_news_statuses
from db import init_db

# Tunable — applied to the final aggregate only, never folded into the 7
# weights and never touching crowd_score(), per locked decision.
SOLO_MULTIPLIER = 1.08

# v1: the old engine only.  shadow: users get v1, v2 runs beside it and is logged.  v2: users get v2.
ENGINE_MODES = ("v1", "shadow", "v2")
ENGINE_MODE = (os.getenv("RISK_ENGINE") or "shadow").strip().lower()
if ENGINE_MODE not in ENGINE_MODES:
    raise RuntimeError(f"RISK_ENGINE must be one of {', '.join(ENGINE_MODES)}")
# crowd history only counts when at least this many users were active (same name as in the backend)
CROWD_MIN_ACTIVE_USERS = int(os.getenv("CROWD_MIN_ACTIVE_USERS") or 20)

log = logging.getLogger("score-service")

@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    await store.init()
    refresh_if_old()
    # read the news once at start, so the first real request is not the slow one
    warm_up = asyncio.create_task(asyncio.to_thread(get_news_status))
    yield
    warm_up.cancel()


app = FastAPI(title="SafeTours Score Service", version="1.0.0", lifespan=lifespan)


@app.get("/health")
async def health():
    return {"status": "ok"}


def _finalise(result: dict, solo: bool, news_status: dict) -> tuple:
    """The two rules applied on top of either engine: solo traveller, confirmed critical event."""
    score, zone, override = result["score"], result["zone"], None
    alert = result.get("alert_score")
    if solo and score is not None:
        score = round(min(100.0, score * SOLO_MULTIPLIER), 2)
        zone = classify_zone(score)
        alert = None if alert is None else round(min(100.0, alert * SOLO_MULTIPLIER), 2)
    # A confirmed critical event nearby overrides the weighted result.
    if news_status["hard_cap"]:
        score, zone, override, alert = 100.0, "RED", news_status["reason"], 100.0
    return score, zone, override, alert


def _build_response(lat, lng, crowd_count, community_reports, solo, weather, news_status, now=None,
                    activity=None, baseline=None):
    """Returns (response, feature-log row or None)."""
    weather_val, weather_stale = weather
    stale = tuple(
        name for name, is_stale in (("weather", weather_stale), ("news", news_status.get("stale"))) if is_stale
    )
    moment = now or datetime.now(timezone.utc)

    old = compute_score(
        lat=lat,
        lng=lng,
        crowd_count=crowd_count,
        community_reports=community_reports,
        weather_val=weather_val,
        news_delta=news_status["delta"] if news_status.get("available", True) else None,
        now=moment,
        stale=stale,
    )
    old_final = _finalise(old, solo, news_status)

    new, new_final = None, None
    if ENGINE_MODE != "v1":
        try:
            new = engine_v2.compute(
                lat, lng, crowd_count, community_reports, weather_val, news_status, now=moment, stale=stale,
                solo=solo, activity=activity, baseline=baseline,
            )
            new_final = _finalise(new, solo, news_status)
        except Exception:
            if ENGINE_MODE == "v2":
                log.exception("engine v2 failed, serving v1")
            else:
                log.exception("engine v2 failed in shadow")
            new = None

    serve_new = ENGINE_MODE == "v2" and new is not None
    result, (final_score, zone, override, alert) = (new, new_final) if serve_new else (old, old_final)

    reasons = result["reasons"]
    if news_status.get("reason") and news_status["reason"] not in reasons:
        reasons = [news_status["reason"], *reasons]

    response = ScoreResponse(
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
        engine="v2" if serve_new else "v1",
        highlights=result.get("highlights", []),
        alert_score=alert if serve_new else None,
        shadow={"score": new_final[0], "zone": new_final[1]} if ENGINE_MODE == "shadow" and new else None,
    )

    row = None
    if now is None and new is not None and new["features"] is not None:  # replayed times are not logged
        row = (h3.latlng_to_cell(lat, lng, H3_RESOLUTION), moment, old_final[0], old_final[1],
               new_final[0], new_final[1], new["features"])
    return response, row


async def _log(rows: list) -> None:
    try:
        await store.log_features([r for r in rows if r])
    except Exception:  # logging must never affect scoring
        log.exception("feature log write failed")


async def _baselines(points: list, now: datetime) -> dict:
    """hex -> crowd baseline for the (lat, lng) points; empty when there is no history yet."""
    if ENGINE_MODE == "v1" or not points:
        return {}
    try:
        cells = [h3.latlng_to_cell(lat, lng, H3_RESOLUTION) for lat, lng in points]
        return await store.baselines(cells, now, CROWD_MIN_ACTIVE_USERS)
    except Exception:
        log.exception("crowd history read failed")
        return {}


@app.post("/crowd/observations", dependencies=[Depends(verify_api_key)])
async def crowd_observations(req: ObservationRequest):
    at = req.at if req.at.tzinfo else req.at.replace(tzinfo=timezone.utc)
    await store.add_observation(at, req.total, req.counts)
    return {"stored": True}


@app.post("/score", response_model=ScoreResponse, dependencies=[Depends(verify_api_key)])
async def score(req: ScoreRequest, background: BackgroundTasks):
    refresh_if_old()  # festival calendar, in the background
    # weather_service and news_service both do blocking `requests` calls:
    # run them off the event loop, same reasoning as db.py's aiosqlite-only
    # rule (a blocking network call here would stall every other request).
    weather, news_status = await asyncio.gather(
        asyncio.to_thread(get_weather, req.lat, req.lng),
        asyncio.to_thread(get_news_status, req.lat, req.lng),
    )
    found = await _baselines([(req.lat, req.lng)] if req.crowd_count is not None else [], datetime.now(timezone.utc))
    response, row = _build_response(
        req.lat, req.lng, req.crowd_count, req.community_reports, req.solo, weather, news_status,
        baseline=found.get(h3.latlng_to_cell(req.lat, req.lng, H3_RESOLUTION)),
    )
    background.add_task(_log, [row])
    return response


@app.post("/score/batch", response_model=BatchResponse, dependencies=[Depends(verify_api_key)])
async def score_batch(req: BatchRequest, background: BackgroundTasks):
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

    found = await _baselines(
        [(c.lat, c.lng) for c in req.cells if c.crowd_count is not None], at or datetime.now(timezone.utc)
    )

    def build():
        results, rows = [], []
        for cell, area, news_status in zip(req.cells, area_of, news_list):
            response, row = _build_response(
                cell.lat, cell.lng, cell.crowd_count, cell.community_reports, req.solo,
                weather_by_area[area], news_status, now=at, activity=cell.activity,
                baseline=found.get(h3.latlng_to_cell(cell.lat, cell.lng, H3_RESOLUTION)) if found else None,
            )
            results.append(BatchResult(id=cell.id, **response.model_dump()))
            rows.append(row)
        return results, rows

    events = news_list[0].get("events", [])
    results, rows = await asyncio.to_thread(build)
    background.add_task(_log, rows)
    return BatchResponse(
        results=results,
        news_events=[{k: e[k] for k in ("keyword", "title", "source", "published", "places")} for e in events],
    )
