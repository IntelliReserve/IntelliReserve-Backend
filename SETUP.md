# IntelliReserve — setup, testing and verification

IntelliReserve is the updated version of Campus Resource Manager, by Mohammed Suhail Ahmed Khan. This guide covers both repositories. Everything runs locally and free: no paid APIs, keys or subscriptions.

## Requirements and layout

* Node.js 22 (LTS) and npm
* Docker Desktop (for MongoDB 7 as a single-node replica set — transactions need a replica set)
* Python 3.11 (forecasting and assistant services; optional for booking)
* Ollama with the `tinyllama` model (optional; the assistant works without it)
* Google Chrome (only for the browser end-to-end tests)

Clone both repositories into one folder, side by side:

```powershell
mkdir IntelliReserve; cd IntelliReserve
git clone https://github.com/<account>/IntelliReserve-Backend.git backend
git clone https://github.com/<account>/IntelliReserve-Frontend.git frontend
```

```
IntelliReserve/
  backend/                          API + Python services (this repository)
    Start-IntelliReserve.bat        Windows launcher
    Stop-IntelliReserve.bat
    tools/IntelliReserve.ps1        launcher logic
  frontend/                         React app
```

The folder names `backend`/`frontend` are recommended. The launcher and the browser tests also find the GitHub default names (`IntelliReserve-Backend`/`IntelliReserve-Frontend`), or you can set `IR_FRONTEND_DIR` (launcher) and `IR_BACKEND_DIR` (browser tests).

## Option A — Windows launcher (recommended)

Run these from the `backend` folder (double-clicking the `.bat` files also works). First time, or to repair an installation:

```bat
Start-IntelliReserve.bat --setup
```

Before the first setup, if you want it to create the first administrator, copy `.env.example` to `.env` and set `BOOTSTRAP_USERNAME` and `BOOTSTRAP_PASSWORD` (12+ characters). If `.env` is missing, setup creates it with a random `SESSION_SECRET`; you can then add the bootstrap values and run setup again.

Setup installs what is missing and never deletes data. It runs `npm ci` only where `node_modules` is missing, creates `backend\.env` from `.env.example` with a random `SESSION_SECRET`, creates the Python virtual environments (`backend\.venv` for forecasting, `backend\chat_api\.venv` for the assistant), trains the forecast model only if no model exists, creates the `ir-mongo` container (data in the Docker volume `ir-mongo-data`) and initialises the replica set if needed, adds any missing rooms, creates the first admin from `BOOTSTRAP_USERNAME` / `BOOTSTRAP_PASSWORD` if no admin exists, and pulls TinyLlama if Ollama is installed.

Every day:

```bat
Start-IntelliReserve.bat          :: starts Docker/MongoDB if needed, the API, forecasting, assistant and web app, then opens http://localhost:5173
Start-IntelliReserve.bat --status :: what is running, and who started it
Stop-IntelliReserve.bat           :: stops only what the launcher started
Stop-IntelliReserve.bat --stop-db :: also stops the MongoDB container if the launcher started it (the data volume is kept)
```

The launcher does not reinstall dependencies, reseed, retrain or re-download on a normal start. A service whose port is already in use is not started twice and is never stopped by the launcher. Started processes are recorded with their start time in `backend\.ir-run\processes.json`; logs are in `backend\.ir-run\logs\`.

## Option B — manual setup

### 1. Database

```sh
docker run -d --name ir-mongo -p 127.0.0.1:27017:27017 -v ir-mongo-data:/data/db mongo:7 --replSet rs0 --bind_ip_all
docker exec ir-mongo mongosh --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'localhost:27017'}]})"
docker exec ir-mongo mongosh --quiet --eval "db.hello().isWritablePrimary"   # wait until: true
```

This is local-only. Production MongoDB needs authentication, private networking and backups. Never commit credentials.

### 2. API (`backend`)

```powershell
cd backend
Copy-Item .env.example .env
npm ci
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # paste as SESSION_SECRET in .env
```

In `.env` set `MONGO_URI=mongodb://127.0.0.1:27017/intellireserve?replicaSet=rs0&directConnection=true`, and `BOOTSTRAP_USERNAME` / `BOOTSTRAP_PASSWORD` (12+ characters). Then:

```powershell
npm run create:admin     # once; remove BOOTSTRAP_PASSWORD from .env afterwards
npm run seed             # adds missing synthetic rooms; never changes existing ones
npm run dev              # http://127.0.0.1:8000/api/health
```

`CAMPUS_TIMEZONE` (default Asia/Kolkata) is used to interpret booking dates and times.

### 3. Web app (`frontend`, separate terminal)

```powershell
cd frontend
Copy-Item .env.example .env     # optional: VITE_CAMPUS_NAME for branding
npm ci
npm run dev                     # http://localhost:5173 (proxies /api to 127.0.0.1:8000)
```

Sign in with the bootstrap admin, create a coordinator in User Management, then sign in as the coordinator to make requests. "Request admin access" on the login page creates a request that an existing admin must approve.

### 4. Forecasting service (optional)

```powershell
cd backend
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip setuptools   # the bundled versions have known advisories
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe ai\routes\ai_routes.py          # http://127.0.0.1:5005/health
```

The trained model (`ai/models/prophet_model.json` + `model_metadata.json`) is generated, not stored in the repository. `Start-IntelliReserve.bat --setup` creates it if it is missing; manually, run the commands below **before starting the service** (about a minute). The pinned end date and seed reproduce the model and the metrics in `docs/ARCHITECTURE.md` exactly; without `--end-date` the data ends today and the numbers differ.

```powershell
.\.venv\Scripts\python.exe ai\dataset\extract_bookings.py --end-date 2026-12-12 --seed 42   # SYNTHETIC data
.\.venv\Scripts\python.exe ai\models\prepare_dataset.py
.\.venv\Scripts\python.exe ai\models\train_model.py         # prints hold-out MAE/RMSE vs baselines
```

### 5. Assistant service (optional)

```powershell
cd backend
py -3.11 -m venv chat_api\.venv
.\chat_api\.venv\Scripts\python.exe -m pip install --upgrade pip setuptools
.\chat_api\.venv\Scripts\python.exe -m pip install -r chat_api\requirements.txt
ollama pull tinyllama                                       # optional fallback model
.\chat_api\.venv\Scripts\python.exe chat_api\main.py        # http://127.0.0.1:8001/health
```

Do not expose the Python services or Ollama publicly; they bind to 127.0.0.1.

## Tests

All automated tests use their own databases whose names end in `_test`; the harness refuses any other name, so development data cannot be touched.

| Command (directory) | What it runs | Needs |
|---|---|---|
| `npm test` (backend) | Jest unit tests: quota formula, time parsing, validation, login limiter, auth contracts | – |
| `npm run test:ranking` (backend) | Ranking algorithm tests | – |
| `npm run test:integration` (backend) | Real app + real MongoDB: booking rules, concurrency (parallel approvals), reallocation (manual scenario), authorization, AI proxies | MongoDB replica set; uses `intellireserve_test` (override with `MONGO_TEST_URI`) |
| `npm run test:all` (backend) | the three above | |
| `.venv\Scripts\python -m pytest ai\tests` (backend) | Forecasting pipeline and HTTP service | `pip install -r requirements-dev.txt` |
| `chat_api\.venv\Scripts\python -m pytest chat_api\tests` (backend) | Parser and assistant endpoint | `pip install -r chat_api\requirements-dev.txt` |
| `npm test` (frontend) | Vitest component tests | – |
| `npm run build` (frontend) | Production build | – |
| `npm run test:e2e` (frontend) | Playwright, real Chrome: full override/reallocation flow | both repos side by side, MongoDB, Chrome; uses ports 8100/5180 and `intellireserve_e2e_test` |

CI (GitHub Actions) runs everything except the browser tests, using a disposable MongoDB container.

## Manual acceptance test

1. As admin, create `coordinator1` and `coordinator2`.
2. As coordinator1, request A-101 on a future date, 10:00–12:00, Dr. Test Kumar (CSE), 30 attendees, "Coding Workshop". As admin, approve it.
3. As coordinator2, request A-101 on the same date, 11:00–13:00, Dr. Test Ravi, "AI Event". The form reports the conflict; request an override with a reason.
4. As admin, approve the AI Event. The dialog lists A-102 (85 %), A-103 (80 %), A-104 (77 %) with a score breakdown. Choose A-102.
5. As coordinator1, My Bookings shows "Action needed: room change". Open the bell, accept A-102.
6. Both bookings are approved; the Coding Workshop is in A-102. Dr. Test Kumar shows 1/20 credits for that month; priority stays 100.
7. Open Booking Approvals in two tabs and approve the same request in both: the second tab gets "Booking is already approved" and no extra credit is charged.

## Deployment (instructions only; not deployed)

Build the frontend (`npm run build`), set `WEB_DIST` to the absolute path of `frontend/dist`, `NODE_ENV=production`, `APP_ORIGINS=https://your-domain`, a strong `SESSION_SECRET` and an authenticated replica-set `MONGO_URI`. Put an HTTPS reverse proxy in front (`TRUST_PROXY=1` only when exactly one trusted proxy terminates HTTPS). Keep the Python services and Ollama on private networking or leave them off; the app works without them.

## Known limitations

* The forecast is trained on **synthetic** data and predicts campus-wide daily totals; it says nothing about real demand or individual rooms.
* The login rate limiter is in memory (per process). Multiple API instances would need a shared store.
* The priority score is advisory and, as in the original design, is never restored automatically.
* No e-mail or push notifications: coordinators see room-change requests in the app (polled every 15 s while the tab is visible).
* The project has not been deployed at an institution or load-tested; concurrency correctness is tested, throughput is not measured.
