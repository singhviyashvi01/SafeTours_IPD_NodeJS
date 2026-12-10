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
import risk_model
import store
from nlp import service as nlp_service
from hex_data import H3_RESOLUTION
from score_engine import compute_many, classify_zone
from calendar_service import refresh_if_old
from weather_service import get_weather, weather_area
from news_service import get_news_status, get_news_statuses
from db import init_db

# Tunable — applied to the final aggregate only, never folded into the 7
# weights and never touching crowd_score(), per locked decision.
SOLO_MULTIPLIER = 1.08

# crowd history only counts when at least this many users were active (same name as in the backend)
CROWD_MIN_ACTIVE_USERS = int(os.getenv("CROWD_MIN_ACTIVE_USERS") or 20)

log = logging.getLogger("score-service")

@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    await store.init()
    risk_model.current()  # load now, not during the first request
    nlp_service.warm()  # the language model too, in the background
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
    """The two rules applied on top of the engine: solo traveller, confirmed critical event."""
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


def _stale(weather, news_status) -> tuple:
    flags = (("weather", weather[1]), ("news", news_status.get("stale")))
    return tuple(name for name, is_stale in flags if is_stale)


def _inputs(lat, lng, crowd_count, community_reports, solo, weather, news_status, now=None,
            activity=None, baseline=None) -> dict:
    """The engine's arguments for one place, plus the topics its verified reports mention."""
    community_reports, topics = nlp_service.apply_to_reports(community_reports)
    return {
        "topics": topics,
        "lat": lat, "lng": lng, "crowd_count": crowd_count, "community_reports": community_reports,
        "weather_val": weather[0], "news_status": news_status, "now": now or datetime.now(timezone.utc),
        "stale": _stale(weather, news_status), "solo": solo, "activity": activity, "baseline": baseline,
    }


def _run_engine(inputs: list) -> list:
    """One engine result per input. If the learned model fails, the hand-set rules answer."""
    inputs = [{k: v for k, v in one.items() if k != "topics"} for one in inputs]
    try:
        return compute_many(inputs, model=risk_model.current())
    except Exception:
        log.exception("learned model failed, using the hand-set rules")
        return compute_many(inputs)


def _build_response(inputs: dict, result: dict, news_status: dict, replayed: bool = False):
    """Returns (response, feature-log row or None)."""
    final_score, zone, override, alert = _finalise(result, inputs["solo"], news_status)

    reasons, highlights = result["reasons"], result["highlights"]
    # only when the reports actually count towards the score
    if inputs["topics"] and result["breakdown"]["community_reports"] > 0:
        said = f"Reports here mention {', '.join(inputs['topics'][:2])}"
        reasons, highlights = [said, *reasons], [said, *highlights]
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
        model=result["model"],
        highlights=highlights,
        alert_score=alert,
    )

    row = None
    if not replayed and result["features"] is not None:  # replayed times are not logged
        cell = h3.latlng_to_cell(inputs["lat"], inputs["lng"], H3_RESOLUTION)
        row = (cell, inputs["now"], final_score, zone, result["model"], result["features"])
    return response, row


async def _log(rows: list) -> None:
    try:
        await store.log_features([r for r in rows if r])
    except Exception:  # logging must never affect scoring
        log.exception("feature log write failed")


async def _baselines(points: list, now: datetime) -> dict:
    """hex -> crowd baseline for the (lat, lng) points; empty when there is no history yet."""
    if not points:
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
    inputs = _inputs(req.lat, req.lng, req.crowd_count, req.community_reports, req.solo, weather, news_status,
                     baseline=found.get(h3.latlng_to_cell(req.lat, req.lng, H3_RESOLUTION)))
    response, row = _build_response(inputs, _run_engine([inputs])[0], news_status)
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
        inputs = [
            _inputs(c.lat, c.lng, c.crowd_count, c.community_reports, req.solo, weather_by_area[area], news_status,
                    now=at, activity=c.activity,
                    baseline=found.get(h3.latlng_to_cell(c.lat, c.lng, H3_RESOLUTION)) if found else None)
            for c, area, news_status in zip(req.cells, area_of, news_list)
        ]
        for cell, one, result, news_status in zip(req.cells, inputs, _run_engine(inputs), news_list):
            response, row = _build_response(one, result, news_status, replayed=at is not None)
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
