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

## The risk engine

One engine, `score_engine.py`: the seven factors and team weights, a model that combines them, confirmed
severe events that cannot be averaged away, and a confidence value.

| `RISK_MODEL` in `.env` | Factors are combined by |
|---|---|
| `gbm` (default) | the gradient-boosting model in `ml/model/`, **trained on mock data** |
| `rules` | hand-set curves and interactions; also used if the model cannot be loaded |

The crowd factor compares with what is normal for that place and hour once there is history (MSTL, or a
weekly median when history is patchy). See [ml/README.md](ml/README.md).

```powershell
.venv\Scripts\python scenarios.py   # 16 situations: learned model and rules
.venv\Scripts\python ml\train.py    # retrain after changing the data in ml/data/
.venv\Scripts\python ahp.py         # check the factor weights (changes nothing)
```

The local file `safetours_service.db` holds the crowd history (8 weeks) and the score log (one row per
hex per hour, 90 days). No user IDs are stored.

## Report and news text

What a community report says can raise or lower its severity within fixed bounds, and a language model
removes news keyword matches that are not current events. Download the model once, otherwise only word
rules are used:

```powershell
.venv\Scripts\python -m nlp.download_model
```

Settings, method and test results: [nlp/README.md](nlp/README.md).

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

- News is matched by keywords and then filtered by a language model; some false matches still get through.
- A news event can only force RED if it names one of the 43 localities in `gazetteer.py`.
- Calm daytime areas stay GREEN or YELLOW unless there is a confirmed event or a crush.
- The crowd baseline needs at least 20 active users and three weeks of history; until then it is not used.
