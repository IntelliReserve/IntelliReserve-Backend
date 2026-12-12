# IntelliReserve — architecture

This document describes the system as implemented in this repository and the companion frontend repository. Formulas and rules are taken from the source code; file references are given so each statement can be checked.

## 1. Components

```mermaid
flowchart LR
  subgraph Browser
    UI["React SPA<br/>(frontend repo, Vite dev server :5173)"]
  end
  subgraph Local machine / private network
    API["Express API :8000<br/>sessions, RBAC, CSRF/Origin check,<br/>transactions"]
    DB[("MongoDB 7<br/>replica set rs0 :27017")]
    FC["Forecasting service :5005<br/>Flask + Prophet<br/>(synthetic training data)"]
    CH["Assistant service :8001<br/>FastAPI, deterministic parser"]
    OL["Ollama :11434<br/>TinyLlama (optional fallback)"]
  end
  UI -- "JSON + session cookie<br/>X-Requested-With header" --> API
  API -- "Mongoose, multi-document transactions" --> DB
  API -- "HTTP, 2-8 s timeouts (optional)" --> FC
  API -- "HTTP + active room list, 45 s timeout (optional)" --> CH
  CH -- "HTTP, 8 s timeout" --> FC
  CH -. "date extraction only, validated" .-> OL
```

* Only the API talks to MongoDB. The Python services are stateless HTTP services bound to `127.0.0.1`.
* Booking, approval and reallocation never depend on the Python services: every call has a timeout, and failure degrades to "no forecast" (`src/services/forecastClient.js`, `src/routes/ai.js`).
* In production the API can serve the built SPA (`WEB_DIST`) so cookies stay same-origin.

## 2. Data model (MongoDB collections)

| Collection | Key fields | Indexes / constraints |
|---|---|---|
| `users` (`src/models/user.js`) | `username` (unique), `password` (bcrypt, cost 12), `role` ∈ {admin, coordinator}, `status` ∈ {active, disabled} | unique username |
| `resources` (`resource.js`) | `name` (unique), `type` ∈ {hall, classroom}, `block`, `wing` ∈ {A–D}, `floor`, `capacity`, `creditCost`, `isActive`, `lockVersion` (hidden; concurrency) | unique name |
| `bookings` (`booking.js`) | `coordinator` → users, faculty name/email/department/designation, `eventTitle`, `eventDescription`, `resource` → resources, `startTime`, `endTime`, `expectedAttendees`, `status` ∈ {pending, approved, rejected, reallocation_pending}, `isConflict`, `conflictReason`, `overriddenBooking` → bookings, `priorityScoreAtBooking`, `creditsCharged`, `decidedBy`, `decidedAt`, `rejectionReason` | `{resource, startTime, endTime}`, `{facultyEmail, status, startTime}`, `{coordinator, createdAt}`, `{status, createdAt}` |
| `reallocationrequests` (`reallocationRequest.js`) | `displacedBooking` → bookings, `overrideBooking`, `coordinator` → users, `suggestedHall` → resources, `startTime`, `endTime` (copied from the displaced booking), `status` ∈ {pending, accepted, rejected}, `sentBy` | **unique partial index**: one *pending* request per displaced booking |
| `facultyprofiles` (`facultyProfile.js`) | `email` (unique, lower-case), `name`, `department`, `monthlyQuota` (20), `priorityScore` (100, min 0), `accountingVersion` (concurrency) | unique email |
| `locks` (`lock.js`) | `_id` (lock name), `version` | used for `admin-membership` |
| `sessions` | managed by connect-mongo (8 h TTL) | TTL index |

Faculty are *beneficiaries* identified by e-mail; they do not log in.

## 3. State transitions

### Booking

```mermaid
stateDiagram-v2
  [*] --> pending: coordinator submits (POST /api/bookings)
  pending --> approved: admin approves, room free (credits charged)
  pending --> rejected: admin rejects
  approved --> reallocation_pending: an override for this slot is approved<br/>and a replacement room is held
  reallocation_pending --> approved: coordinator accepts the held room<br/>(booking moves to that room)
  reallocation_pending --> rejected: coordinator declines
  approved --> [*]
  rejected --> [*]
```

* An **override request** is a `pending` booking with `isConflict: true` and `overriddenBooking` set. Approving it (`PATCH /api/bookings/:id/approve`) returns ranked alternatives instead of approving; the admin then calls `POST /api/reallocation/send`, which in **one transaction** approves the override, moves the displaced booking to `reallocation_pending` and creates a `pending` ReallocationRequest that **holds** the chosen room.
* If the overridden booking is no longer approved/overlapping when the override is approved, the override is approved as a normal request.
* Approving or rejecting a booking that is not `pending` returns **409** ("Booking is already …"), so double clicks cannot double-charge credits.

### Reallocation request

```mermaid
stateDiagram-v2
  [*] --> pending: admin sends suggestion (holds the room)
  pending --> accepted: displaced coordinator accepts (room re-checked)
  pending --> rejected: displaced coordinator declines
  accepted --> [*]
  rejected --> [*]
```

## 4. Occupancy and concurrency (`src/services/occupancy.js`)

**Occupancy rule.** A room is occupied for `[start, end)` by (a) an *approved* booking that overlaps, or (b) a *hold*: a pending ReallocationRequest whose `suggestedHall` is the room and whose interval overlaps. Pending booking *requests* do not occupy a room (several coordinators may request the same slot; the admin decides). Intervals are half-open: `A.start < B.end && A.end > B.start`, so 10:00–12:00 and 12:00–13:00 do not conflict.

**Problem fixed (audit F-01).** Check-then-write inside a MongoDB transaction is not enough: transactions use snapshot isolation, so two concurrent approvals for the same room both see "free" and both commit (write skew). This was reproduced: 20 of 20 concurrent overlapping approvals double-booked without a lock.

**Solution: per-room serialization inside the transaction.**

```mermaid
sequenceDiagram
  participant A as Approval A
  participant B as Approval B
  participant R as resources (A-101)
  A->>R: findOneAndUpdate($inc lockVersion)  [in txn]
  B->>R: findOneAndUpdate($inc lockVersion)  [in txn]
  Note over B,R: WriteConflict - B's transaction aborts
  A->>A: check occupancy (free) and save approval
  A->>R: commit
  B->>B: withTransaction retries on a fresh snapshot
  B->>R: $inc lockVersion (succeeds now)
  B->>B: check occupancy - sees A's approval - 409
```

* Every write path that can occupy a room (approve, send suggestion, accept suggestion) first increments `lockVersion` on each room it touches, in sorted id order (no deadlock), then re-checks occupancy, then writes.
* Faculty credit accounting increments `facultyProfiles.accountingVersion` in the same transaction, serializing concurrent approvals for the same faculty so totals are not lost.
* Removing an admin increments the `admin-membership` lock document, so two concurrent removals cannot remove the last two admins.
* `withTransaction` retries `TransientTransactionError`s; the retried attempt sees the committed state and returns 409.
* Verified by `tests/integration/concurrency.test.js` against a real replica set (20 parallel approvals → exactly one wins). With the room lock removed the test fails.

## 5. Credits, quota and priority (`src/services/occupancy.js`, `applyApprovalAccounting`)

These are the original project rules, made consistent and documented; no new policy was introduced.

* Each room has a `creditCost` (seeded rooms: 1). Credits are charged **once, when a booking becomes approved** (normal approval or an approved override), and stored on the booking as `creditsCharged`.
* Usage is counted per faculty e-mail per **calendar month of the event** in the campus timezone (previously it was the month of "now", so a December approval for a January event counted against December).
* Quota: `monthlyQuota` = 20 credits.
* If an approval takes the month's approved total above the quota:
  `excess = (approvedBefore + cost) − quota`,
  `penalty = 10 + floor(excess / 5) × 5`,
  `priorityScore = max(0, priorityScore − penalty)`.
  The penalty applies to each approval that ends above the quota. The score is **advisory** (shown to admins), never refunded and never reset automatically, and does not block approval.
* Worked example (the manual acceptance scenario): Dr. Test Kumar has 0 approved credits; approving his A-101 booking (cost 1) gives 1/20, no excess, score stays 100.
* `GET /api/bookings/faculty/:email?month=YYYY-MM` reports `approvedCredits` and `pendingCredits` separately.

## 6. Room ranking (`src/services/ranking.js`, `reallocationEngine.js`)

Candidates: active rooms of the same type as the original, capacity ≥ the original room's capacity, not the original room, and not occupied (approved bookings or holds) during the displaced booking's interval. For each candidate:

* `capacityScore = 1 − min((candidate.capacity − original.capacity) / original.capacity, 1)`
* `proximityScore = 1 / (1 + 3·|wing distance| + 5·|floor difference| + |room-number difference| + cross-block penalty)`
* `utilizationScore = 1 / (1 + approved bookings of the candidate in the previous 7 days)`
* `score = 0.5·capacity + 0.3·proximity + 0.2·utilization`; ties broken by name, then id; top 3 returned.

Manual scenario (all rooms 60 seats, no recent use): A-102 → 0.5 + 0.3·0.5 + 0.2 = **0.85**, A-103 → 0.5 + 0.3·(1/3) + 0.2 = **0.80**, A-104 → 0.5 + 0.3·0.25 + 0.2 = **0.775** (floating point gives 0.77499…, shown as 77 %, matching the manual test). The weights are heuristics, not learned.

## 7. Forecasting (`ai/`)

* **Data: synthetic.** `ai/dataset/extract_bookings.py` generates one year of bookings from hand-written rules (weekly pattern, exam and holiday months, festival weeks, event spikes). It is not campus data, and every API response that contains predictions says so.
* **Preparation:** daily totals, with zero-booking days filled in (the original code dropped them, so the model never saw an empty Sunday).
* **Model:** Prophet with weekly seasonality only. `daily_seasonality` was removed (there is one row per day), and yearly seasonality is not fitted (one year of data).
* **Evaluation:** chronological hold-out of the last 56 days (no shuffling), compared with two baselines. Results for the model produced by the pinned generation command (`extract_bookings.py --end-date 2026-12-12 --seed 42`, then `prepare_dataset.py` and `train_model.py`; written to `ai/models/model_metadata.json`):

  | Method | MAE (bookings/day) | RMSE |
  |---|---:|---:|
  | Prophet | 7.39 | 8.92 |
  | Seasonal naive (repeat last week) | 8.02 | 10.52 |
  | Training mean | 11.59 | 13.82 |

  These numbers show how well the model recovers the generator's rules. They are **not** evidence of real-world accuracy.
* **Demand levels:** thresholds are percentiles of daily totals in the training data: LOW < P33 (11), HIGH ≥ P80 (30), MEDIUM otherwise. The original code clipped the predicted *count* into [0, 1] and called > 0.7 HIGH, so every weekday was HIGH. Over the next 30 days the old rule gave 30 HIGH days; the new rule gives 20 MEDIUM and 10 LOW.
* **Scope:** campus-wide daily totals only. The model has no room-level or hour-level information; the former per-wing multipliers were removed.
* **Storage:** Prophet JSON (`prophet.serialize`) plus metadata, not pickle, so loading the model cannot execute code.
* **Use in the app:** an advisory note when a booking falls on a HIGH day, and the analytics page. Approval never depends on it.

## 8. Assistant (`chat_api/`)

* **Deterministic understanding** (`chat_api/parsing.py`): intents (greeting, help, demand, availability, booking action), dates (ISO, "15 December 2026", "Dec 15", "tomorrow", "next Monday", fixed-date holidays), and times; ambiguous `dd/mm` vs `mm/dd` dates are refused with an example.
* **Grounding:** rooms and blocks are resolved only against the active rooms the API sends with each message. Unknown names ("Hall A1") are reported, never invented. A block is treated as a block, not a hall.
* **Numbers come only from the forecasting service.** The reply text is templated around them.
* **TinyLlama** (local, via Ollama) is used only when the message clearly names a date in words the parser does not understand. Its output must parse, be within a year, and quote words from the message. Even then it is only offered as "Did you mean …?" — during testing TinyLlama mapped "christmas day" to today's date, so model dates are never used directly.
* The assistant cannot see bookings or availability and says so when asked.
* `/health` reports whether Ollama and the forecasting service are reachable; the UI shows Online / Limited / Offline from it.

## 9. Security controls (summary)

| Control | Where |
|---|---|
| bcrypt (cost 12), equal-time login failure (dummy hash), generic 401 | `authController.js` |
| Session regeneration on login; HttpOnly, SameSite=Lax cookie; Secure in production; 8 h TTL | `app.js` |
| User and role reloaded from DB on every protected request | `middlewares/requireAuth.js` |
| CSRF: `X-Requested-With` required on state-changing `/api` calls + Origin allow-list | `middlewares/security.js` |
| Login rate limit: 5 failures / account / 15 min, 50 / IP | `middlewares/loginRateLimit.js` (in-memory: single instance only) |
| Input validation (types, lengths, ObjectIds, strict dates) and 100 kB body limit | `utils/validation.js`, `utils/time.js` |
| Admin cannot remove self; last active admin cannot be removed (transactional) | `authController.js` |
| Security headers (nosniff, frame DENY, referrer policy, no-store on API) | `middlewares/security.js` |
| Python services bound to 127.0.0.1; no pickle | `ai/routes/ai_routes.py`, `chat_api/main.py` |
