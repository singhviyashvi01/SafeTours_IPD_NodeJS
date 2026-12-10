# SafeTours score service

FastAPI service that turns a location, the community reports and the crowd count into a risk score
(0-100) and a zone (GREEN / YELLOW / ORANGE / RED / UNKNOWN). The Node backend calls it for the map,
the geofence check, routes and the assistant (see "With the backend").

All commands run in PowerShell from this folder.

## Set up (once)

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
```

Copy `.env.example` to `.env` and fill in the three values. `.env` is never committed.

## Run

```powershell
.venv\Scripts\python -m uvicorn main:app --host 0.0.0.0 --port 8000
```

## Try it

```powershell
$key = ((Get-Content .env | Select-String '^SAFETOURS_API_KEY=') -split '=',2)[1]
Invoke-RestMethod http://127.0.0.1:8000/health
Invoke-RestMethod http://127.0.0.1:8000/score -Method Post -Headers @{'X-API-Key'=$key} -ContentType 'application/json' -Body '{"lat":19.0596,"lng":72.8295,"crowd_count":5}'
```

## Test

```powershell
.venv\Scripts\python -m unittest discover -s tests -v
```

## With the backend

Start this service, then the backend. The backend needs the same `SAFETOURS_API_KEY` in `backend/.env`.
Its log shows `[scoreService] connected` on the first risk request. If this service is off, the backend
scores with its own engine and says "Backup scoring" next to the score.

| Endpoint | Use |
|---|---|
| `POST /score` | one place |
| `POST /score/batch` | up to 3000 places in one call: `{"cells":[{"id","lat","lng","crowd_count"?,"activity"?,"community_reports"?}],"solo"?,"at"?}` |
| `POST /crowd/observations` | users per hex, sent by the backend every 15 minutes |

## The two engines

Set `RISK_ENGINE` in `.env`, then restart this service.

| Value | Users see | Also |
|---|---|---|
| `shadow` (default) | v1, as before | v2 runs beside it and is written to the feature log |
| `v2` | v2 | |
| `v1` | v1 | v2 does not run |

```powershell
.venv\Scripts\python scenarios.py       # the situations v2 must get right, v1 against v2
.venv\Scripts\python shadow_report.py   # what v2 would have changed, from real traffic
.venv\Scripts\python ahp.py             # check the factor weights (changes nothing)
```

**v2 in short** (`engine_v2.py`): the same team weights, but saturating factor curves, interaction terms
(night with no people, far from police or hospital, bad weather, festival crowding, solo at night),
confirmed severe events that cannot be averaged away, and a confidence value. The crowd factor compares
with what is normal for that place and hour once three weeks of history exist (`crowd_model.py`).
The coefficients are a hand-calibrated starting point, not learned from data.

The local file `safetours_service.db` holds the crowd history (8 weeks) and the feature log (one row per
hex per hour, 90 days). No user IDs are stored.

## Reading the answer

| Field | Meaning |
|---|---|
| `score`, `zone` | `null` / `UNKNOWN` when there is no data for the place. Never treat UNKNOWN as safe. |
| `confidence` | Share of the total weight backed by data (stale data counts half). |
| `unavailable`, `stale` | Factors that had no data, or only older data. |
| `reasons` | News event (if any) and the largest contributors. |
| `override` | Set when a confirmed critical event forced RED. |

## Values that control behaviour

| Value | Where | Meaning |
|---|---|---|
| 2 publishers, 1500 m | `news_service.py` | Needed before a critical event forces RED nearby (cyclone, tsunami, earthquake: city-wide) |
| 15 min / 1 h | `news_service.py` | News cache and how long old news may be reused |
| 10 min / 1 h | `weather_service.py` | Weather cache and stale limit |
| 300 | `new_scores.py` | How slowly extra community reports push the score towards 100 |
| festival windows and multipliers | `calendar_service.py` | Dates come from Google's "Holidays in India" calendar |

## Known limits

- News matching uses rules, so some figures of speech can still slip through (Phase 4 replaces this).
- A news event can only force RED if it names one of the 43 localities in `gazetteer.py`.
- With v2 too, calm daytime areas stay GREEN or YELLOW unless there is a confirmed event or a crush.
- The crowd baseline needs at least 20 active users and three weeks of history; until then it is not used.
