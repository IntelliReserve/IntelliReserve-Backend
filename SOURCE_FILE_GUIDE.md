# Source file guide

First-party files in this repository. Dependency folders, virtual environments, generated data (`ai/dataset/bookings_history.csv`, `ai/models/prophet_dataset.csv`) and the generated model files are excluded. This maps files to responsibilities; test coverage is described in `SETUP.md`.

## Configuration and documentation

| Path | Responsibility |
|---|---|
| `.env.example` | Environment template with placeholders (never real secrets). |
| `.gitignore` | Excludes secrets, dependencies, virtual environments, caches and generated data. |
| `.github/workflows/ci.yml` | CI: Node tests against a disposable MongoDB replica set, Python tests, npm and pip audits. |
| `README.md` | Overview, features, quick start, documentation index. |
| `SETUP.md` | Setup (launcher and manual), tests, manual acceptance test, deployment notes, limitations. |
| `docs/ARCHITECTURE.md` | Components, schemas, state diagrams, concurrency, credits, ranking, forecasting and assistant design. |
| `docs/API.md` | HTTP endpoints, roles, request/response shapes and error codes. |
| `INTERVIEW_GUIDE.md` | How the system works, design decisions and interview questions. |
| `SOURCE_FILE_GUIDE.md` | This file. |
| `package.json`, `package-lock.json` | Node dependencies and scripts (`dev`, `start`, `test`, `test:integration`, `test:all`, `seed`, `create:admin`). |
| `jest.config.js` | Jest settings for unit tests. |
| `ecosystem.config.js` | Optional PM2 definitions for the Python services and Ollama (Linux/macOS paths). |
| `requirements.txt`, `requirements-dev.txt` | Forecasting service dependencies (+ pytest). |

## API (`src/`)

| Path | Responsibility |
|---|---|
| `src/server.js` | Loads `.env`, validates required settings, sets the campus timezone, connects to MongoDB, starts the app on `HOST:PORT`. |
| `src/app.js` | `createApp()`: security headers, CORS, JSON limit, CSRF/Origin check, sessions in MongoDB, routes, error handling, optional static hosting. Used by the server and the tests. |
| `src/middlewares/requireAuth.js` | Reloads the active user and role from the database for each protected request. |
| `src/middlewares/requireRole.js` | Restricts a route to a role. |
| `src/middlewares/security.js` | CSRF defence (`X-Requested-With` + Origin allow-list) and security headers. |
| `src/middlewares/loginRateLimit.js` | In-memory login throttling per account and per IP. |
| `src/utils/validation.js` | `HttpError`, `sendError`, string/e-mail/username/password/ObjectId validators. |
| `src/utils/time.js` | Strict date/time parsing in campus time, month windows, interval overlap. |
| `src/models/user.js` | Users: username, bcrypt hash, role, status. |
| `src/models/resource.js` | Rooms: type, block, wing, floor, capacity, credit cost, active flag, hidden `lockVersion`. |
| `src/models/booking.js` | Bookings: faculty, event, room, interval, attendees, status, override link, credits charged, decision audit. |
| `src/models/reallocationRequest.js` | Room-change suggestions; holds the suggested room for the interval; one pending per displaced booking. |
| `src/models/facultyProfile.js` | Faculty beneficiaries: quota, priority score, `accountingVersion`. |
| `src/models/lock.js` | Named lock documents (admin membership). |
| `src/services/occupancy.js` | Transactions, per-room locks, occupancy (approved + holds), credit totals and approval accounting. |
| `src/services/ranking.js` | Pure room scoring (capacity, proximity, utilization) and top-3 selection. |
| `src/services/reallocationEngine.js` | Loads candidates, occupancy and recent utilization, then ranks. |
| `src/services/forecastClient.js` | Calls to the optional forecasting service with timeouts; never blocks booking. |
| `src/controllers/authController.js` | Login, logout, admin requests, coordinator creation, admin approval/rejection/removal with self and last-admin guards. |
| `src/controllers/bookingController.js` | Create, list, approve (or preview reallocation), reject; faculty credit lookup; fairness stats. |
| `src/controllers/reallocationController.js` | Send suggestion (transaction), accept/decline, list own suggestions. |
| `src/controllers/resourceController.js` | Room list and single/bulk availability. |
| `src/routes/*.js` | Route tables with authentication and role guards (`auth`, `booking`, `resource`, `reallocationRoutes`, `analytics`, `stats`, `ai`). |
| `src/scripts/createAdmin.js` | Creates the first admin from `BOOTSTRAP_*` variables; refuses to overwrite. |
| `seedResources.js` | Adds missing synthetic rooms; never changes existing ones. |

## Forecasting service (`ai/`, Python)

| Path | Responsibility |
|---|---|
| `ai/dataset/extract_bookings.py` | Generates the SYNTHETIC booking history (seeded). |
| `ai/models/prepare_dataset.py` | Daily totals with zero-filled days. |
| `ai/models/train_model.py` | Chronological hold-out evaluation vs baselines, percentile thresholds, saves Prophet JSON + metadata. |
| `ai/models/forecast_model.py` | Cached, safe (non-pickle) model loading and prediction. |
| `ai/models/prophet_model.json`, `model_metadata.json` | Generated by setup, not stored in the repository: trained model and its metadata (data source, metrics, thresholds). |
| `ai/services/demand_service.py` | LOW/MEDIUM/HIGH classification from the thresholds. |
| `ai/services/predict_demand.py`, `predict_single_demand.py` | Command-line wrappers. |
| `ai/routes/ai_routes.py` | Flask service on 127.0.0.1:5005: health, model info, demand, forecasts, synthetic history. |
| `ai/tests/` | pytest: data preparation, evaluation method, thresholds, real Prophet training on a small series, HTTP endpoints, missing-model behaviour. |

## Assistant service (`chat_api/`, Python)

| Path | Responsibility |
|---|---|
| `chat_api/parsing.py` | Deterministic intent, date, time, room and block parsing against the real room list. |
| `chat_api/main.py` | FastAPI service on 127.0.0.1:8001: templated answers from forecast data, validated TinyLlama fallback, `/health`. |
| `chat_api/requirements.txt`, `requirements-dev.txt` | Service dependencies (own virtual environment) and test tools. |
| `chat_api/runtime.txt` | Python version hint for hosting platforms. |
| `chat_api/chat_api.md` | Short pointer to the setup instructions. |
| `chat_api/tests/` | pytest: parser cases and endpoint behaviour (grounding, no fabrication, failures). |

## Tests

| Path | Responsibility |
|---|---|
| `__tests__/` | Jest unit tests (auth contracts, middleware, quota formula, time parsing, validation, login limiter). |
| `tests/ranking.test.cjs` | Ranking algorithm tests. |
| `tests/helpers/testApp.js` | Integration harness: real app + dedicated `_test` database (refuses other names), users, rooms, dates. |
| `tests/integration/*.test.js` | node:test integration suites: booking rules, concurrency, reallocation (manual scenario), authorization, AI proxies. |
| `tests/e2e/server.js`, `drop.js` | Backend for the frontend's Playwright tests (port 8100, `intellireserve_e2e_test`) and its cleanup. |
