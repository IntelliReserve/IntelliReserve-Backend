# IntelliReserve — Backend

IntelliReserve is a campus hall and classroom reservation system: student coordinators request rooms for faculty events, administrators approve them, and priority requests can displace an existing booking with a ranked, held alternative room. It is the updated version of my earlier project, Campus Resource Manager.

- Earlier version: https://github.com/Campus-ResourceManager/Backend
- Frontend: the companion `IntelliReserve-Frontend` repository

This repository contains the Express API, the MongoDB models, and two optional local Python services (a forecasting service and an assistant). Everything runs locally and free.

## Features

- **Bookings without double booking.** Approvals, overrides and room changes run in MongoDB transactions that serialize on the room. Twenty simultaneous approvals for one slot produce exactly one approval (integration-tested).
- **Priority override with reallocation.** An admin can approve a conflicting request. The displaced booking is offered one of the three best free rooms (50 % capacity fit, 30 % proximity, 20 % low recent use). That room is held until its coordinator accepts or declines.
- **Faculty credits.** 20 credits per faculty per month of the event, charged once on approval. Exceeding the quota lowers an advisory priority score.
- **Accounts and security.** Session auth (bcrypt, MongoDB session store), admin/coordinator roles, admin access requests that need approval, protection against removing yourself or the last admin, CSRF/Origin checks, login rate limiting and input validation.
- **Optional forecasting.** Prophet is trained on clearly labelled **synthetic** data and evaluated on a chronological hold-out against baselines. It produces explainable LOW/MEDIUM/HIGH levels.
- **Optional assistant.** A deterministic parser answers demand questions using real room names and forecast numbers, and never invents rooms. A local TinyLlama model is only an optional, validated fallback.

## Architecture

```mermaid
flowchart LR
  UI[React SPA] -->|session cookie, JSON| API[Express API :8000]
  API --> DB[(MongoDB replica set)]
  API -.optional.-> FC[Forecasting :5005<br/>Prophet, synthetic data]
  API -.optional.-> CH[Assistant :8001]
  CH --> FC
  CH -.optional.-> OL[Ollama TinyLlama]
```

Details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) (data model, state diagrams, concurrency design, formulas, forecasting method) and [`docs/API.md`](docs/API.md) (endpoints).

## Tech stack

Node.js 22, Express 5, MongoDB 7 (replica set) with Mongoose 9, connect-mongo, bcrypt; Jest, node:test and Supertest. Python 3.11 with Flask, Prophet and pandas (forecasting) and FastAPI (assistant), and Ollama (optional).

## Quick start

On Windows, clone this repository as `backend` and the frontend as `frontend` in the same folder (see `SETUP.md`), then run from `backend`:

```bat
Start-IntelliReserve.bat --setup   :: first time
Start-IntelliReserve.bat           :: afterwards; opens http://localhost:5173
Stop-IntelliReserve.bat
```

To set up manually, follow [`SETUP.md`](SETUP.md). Short version:

```bash
cp .env.example .env      # set MONGO_URI (replica set), SESSION_SECRET, bootstrap admin
npm ci
npm run create:admin
npm run seed
npm run dev               # http://127.0.0.1:8000/api/health
```

## Tests

```bash
npm run test:all          # Jest unit + ranking + integration (needs MongoDB replica set; uses intellireserve_test)
.venv/Scripts/python -m pytest ai/tests                  # forecasting
chat_api/.venv/Scripts/python -m pytest chat_api/tests   # assistant
```

The last local run passed:
- 31 Jest unit tests
- 6 ranking tests
- 75 integration tests
- 26 forecasting tests
- 65 assistant tests

The browser end-to-end test lives in the frontend repository.

## Documentation

| File | Contents |
|---|---|
| `SETUP.md` | Installation, launcher, tests, manual acceptance test, deployment notes, limitations |
| `docs/ARCHITECTURE.md` | Components, schemas, state transitions, concurrency, credits, ranking, forecasting, assistant |
| `docs/API.md` | HTTP endpoints, roles and error codes |
| `INTERVIEW_GUIDE.md` | How the system works, design decisions and interview questions |
| `SOURCE_FILE_GUIDE.md` | What each file does |

## Limitations

The forecast uses synthetic data and is not evidence of real campus demand. The login rate limiter is per process. The project has not been deployed at an institution or load-tested. See `SETUP.md` → Known limitations.

## Author

- Mohammed Suhail Ahmed Khan
