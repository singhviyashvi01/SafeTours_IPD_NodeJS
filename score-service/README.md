# SafeTours score service

FastAPI service that turns a location, the community reports and the crowd count into a risk score
(0-100) and a zone (GREEN / YELLOW / ORANGE / RED). The Node backend does not call it yet (Phase 2).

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

Start it from this folder: the hex data file is found relative to the current directory.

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

The tests record current behaviour, including known problems (see `tests/test_baseline.py`).
