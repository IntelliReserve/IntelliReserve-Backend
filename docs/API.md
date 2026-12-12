# IntelliReserve — HTTP API

Base path `/api`. JSON in and out. Authentication is a session cookie (`ir.sid`) set by `POST /api/auth/login`.

**Every state-changing request** (POST, PATCH, PUT, DELETE) must send `X-Requested-With: XMLHttpRequest`, and, if the browser sends an `Origin`, it must be listed in `APP_ORIGINS`. Otherwise the API answers **403**. (The frontend's Axios setup sends the header automatically.)

Common errors: `400` invalid input, `401` not signed in, `403` wrong role / CSRF check failed, `404` not found, `409` state conflict (room taken, already decided, last admin), `413` body too large, `429` too many login attempts, `503` optional service unavailable. Error bodies are `{ "message": "..." }`.

## Auth — `/api/auth`

| Method & path | Role | Body / query | Notes |
|---|---|---|---|
| `POST /login` | public | `{username, password, role}` | Rate-limited. Returns `{user: {userId, username, role, status}}`. Same 401 for unknown user and wrong password; a disabled (not yet approved) admin gets 403 only after a correct password. |
| `POST /logout` | signed in | – | Destroys the session. |
| `GET /me` | signed in | – | Current user. |
| `POST /admin/request` | public | `{username, password}` | Creates a **disabled** admin; an active admin must approve. Password 12+ chars (≤ 72 bytes). |
| `POST /register` | admin | `{username, password}` | Creates a coordinator. |
| `GET /coordinators` | admin | – | |
| `DELETE /coordinator/:id` | admin | – | 409 if the coordinator has a booking awaiting a room-change decision. Bookings are kept. |
| `GET /admin/active`, `GET /admin/pending` | admin | – | |
| `PATCH /admin/:id/approve` | admin | – | Activates a pending admin. |
| `DELETE /admin/:id/reject` | admin | – | Deletes a *pending* request (404 if none). |
| `PATCH /admin/:id/disable`, `DELETE /admin/:id/remove` | admin | – | 400 for self, 409 for the last active admin. |

## Bookings — `/api/bookings`

| Method & path | Role | Body / query | Notes |
|---|---|---|---|
| `POST /` | coordinator | `{facultyName, facultyEmail, facultyDepartment, facultyDesignation, eventTitle, eventDescription?, resourceId, date: "YYYY-MM-DD", startTime: "HH:MM", endTime: "HH:MM", expectedAttendees, overrideRequested?, conflictReason?}` | Times are campus-local (`CAMPUS_TIMEZONE`). 201 → pending. 409 `{conflict, overrideAllowed: true}` if an approved booking overlaps (resubmit with `overrideRequested` + `conflictReason`); 409 `overrideAllowed: false` if the room is held for a reallocation. May include an advisory `demandNotice`. |
| `GET /my` | coordinator | – | The caller's bookings, all statuses. |
| `GET /availability` | coordinator | `from=YYYY-MM-DD` (default today), `days` 1–62 (default 14) | Approved bookings in the window (all rooms). |
| `GET /faculty/:email` | coordinator | `month=YYYY-MM` (default: current) | `{priorityScore, monthlyQuota, month, approvedCredits, pendingCredits, usedCredits(=approved), exists}` |
| `GET /fairness-stats` | coordinator | – | Per-faculty usage summary. |
| `GET /pending` | admin | – | Pending requests with coordinator, room and overridden booking. |
| `GET /` | admin | – | All bookings. |
| `PATCH /:id/approve` | admin | – | Normal request → approved, response includes `accounting {creditsCharged, priorityScore, penalty, …}`. Override whose original still holds the slot → `{type: "reallocation", suggestions[≤3], displacedBooking, bookingToApprove}` (nothing written). 409 if not pending or the room is now taken. |
| `PATCH /:id/reject` | admin | `{reason?}` | 409 if not pending. |

## Reallocation — `/api/reallocation`

| Method & path | Role | Body | Notes |
|---|---|---|---|
| `POST /send` | admin | `{bookingId (displaced), overrideBookingId, hallId}` | One transaction: approve override (credits charged), displaced → `reallocation_pending`, create pending request that holds `hallId`. 409 if the hall is not eligible/free or the bookings changed. |
| `GET /my` | coordinator | – | Caller's pending suggestions (with displaced booking and suggested room). |
| `PATCH /accept/:id` | coordinator (owner) | – | Moves the booking to the held room and approves it; 409 if the room is no longer free. |
| `PATCH /reject/:id` | coordinator (owner) | – | Displaced booking → rejected ("Reallocation suggestion declined"). |

## Resources — `/api/resources` (coordinator)

`GET /` active rooms · `GET /:id/availability?date=YYYY-MM-DD&startTime=HH:MM&endTime=HH:MM` → `{available, reason?}` · `GET /availability/bulk?date=&startTime=&endTime=` (each room with `available` and `reason` ∈ {booked, held_for_reallocation}).

## Admin dashboards (admin)

* `GET /api/admin/stats` — live counts: pending bookings, upcoming approved, awaiting reallocation, active rooms, coordinators, active admins, pending admin requests, faculty profiles.
* `GET /api/admin/analytics/history` — `actualMonthlyCounts` (real approved bookings by event month), `topRequestedHalls`, and `monthlyCounts` (**synthetic** training history, `monthlyCountsSource: "synthetic"`).
* `GET /api/admin/analytics/forecast?days=1..90` — proxied from the forecasting service: `{data_source, thresholds, evaluation, forecast: [{date, predicted_bookings, level}]}`; 503 with a message when it is not running.
* `GET /api/admin/analytics/forecast-yearly` — 12 monthly totals of the daily forecast.

## Assistant — `/api/ai` (signed in)

* `GET /chat/health` → `{available, status, ollama, forecast}`.
* `POST /chat` `{message ≤ 1000 chars}` → `{reply, intent, date, halls, block, demand, …}`. The API attaches the active room list. 503 `{reply, available: false}` if the assistant is not running or times out (`CHAT_TIMEOUT_MS`).

## Health

`GET /api/health` → `{status: "ok"}` (no auth).

## Python services (local only, 127.0.0.1)

Forecasting (`:5005`): `GET /health`, `GET /api/ai/model-info`, `GET /api/ai/demand?date=YYYY-MM-DD`, `GET /api/ai/forecast?days=`, `GET /api/ai/forecast-yearly`, `GET /api/ai/history`.
Assistant (`:8001`): `GET /health`, `POST /chat {message, resources[]}`.
