# IntelliReserve — technical interview learning guide

IntelliReserve is the updated version of my Campus Resource Manager project. Answer from the actual source code, and be clear about which parts were added in the update. The update added:
- configurable branding;
- session hardening;
- transactional bookings with per-room locking;
- held reallocation rooms;
- consistent credit accounting;
- an evaluated forecast and a grounded assistant;
- integration, concurrency and browser tests.

Deeper reference: `docs/ARCHITECTURE.md` and `docs/API.md` in the backend repository.

## Architecture and workflows

```text
Browser (React, React Router, Axios, Tailwind)
      | HTTP JSON + cookie (same origin preferred)
      v
Express route -> session check -> role check -> controller
      | Mongoose queries and transactions
      v
MongoDB (users, sessions, resources, bookings, faculty profiles, reallocation requests)
      |
      + optional private Python forecasting service (Flask + Prophet, synthetic data, :5005)
      + optional FastAPI assistant (:8001): deterministic parser -> forecasting service;
        Ollama TinyLlama only as a validated date-extraction fallback
```

Normal booking: coordinator checks availability, enters faculty + event details, submits a pending request; administrator reviews and approves or rejects. The backend uses half-open intervals: existing.start < requested.end AND existing.end > requested.start. A pending override request links to an approved conflicting booking. Admin reviews alternatives and sends one, identifying the exact override request. A MongoDB transaction displaces the old booking, approves the new one, and records a suggestion. The suggested room is *held* (the pending request blocks it for that interval) so nobody else can take it while the coordinator decides. The displaced coordinator can accept or decline their own pending suggestion; acceptance rechecks eligibility and availability and moves the booking. Every write path that can occupy a room increments the room's `lockVersion` inside the transaction before checking occupancy, so concurrent approvals for the same room are serialized: one commits, the other is retried by MongoDB and then sees the conflict (409). Twenty parallel approvals for one slot produce exactly one approval in the integration tests.

Roles: authenticated users are admin or coordinator. Faculty profiles describe beneficiaries; they are not authenticated user accounts. Admin requests start disabled. Coordinator creation is an admin-only operation. Session lookup checks current active database user and role on every protected request.

### Data model

- User: unique username, password hash, role, active/disabled status.
- Resource: unique name, type hall/classroom, block, wing, floor, capacity, active flag, creditCost, hidden lockVersion (concurrency).
- FacultyProfile: unique email, name, department, quota (20 default), priority score (100 default, min 0), accountingVersion.
- Booking: coordinator ObjectId, faculty details, event metadata, resource reference, start/end, expected attendees, status (pending, approved, rejected, reallocation_pending), conflict link, priority score snapshot, credits charged, decided by/at.
- ReallocationRequest: displaced booking, override booking, coordinator, suggested room, interval (the hold), decision state; at most one pending per displaced booking (unique partial index).
- Lock: named lock documents (admin membership).
- Session documents: managed by connect-mongo, with expiry.

### Ranking example

The original 50% capacity, 30% proximity, 20% utilization formula is retained. Active same-type resources are filtered for occupancy, minimum original room capacity and origin exclusion. Capacity = 1 - min((candidate capacity - required capacity)/required capacity,1); utilization = 1/(1+approved booking count over previous seven days). Proximity = 1/(1+3*wing Manhattan distance+5*floor distance+room difference+cross-block penalty). Missing metadata receives conservative finite fallback distances. Sort descending by score, then name, then ID; return three.

For original A-101 in Block 1, 60 seats, and available candidates A-102 (60 seats, 1 booking), B-101 (75 seats, 0 bookings), A-103 (60 seats, 4 bookings):

| Room | Capacity | Proximity | Utilization | Weighted score |
|---|---:|---:|---:|---:|
| A-102 | 1 | 0.5 | 0.5 | 0.750 |
| B-101 | 0.75 | 0.25 | 1 | 0.650 |
| A-103 | 1 | 0.3333 | 0.2 | 0.640 |

These are heuristic weights, not empirically optimized. Batched reads replace two per-candidate queries. In-memory ranking is O(R log R + C + U) time and O(R + C + U) auxiliary space, where R = candidates, C = conflicting bookings, U = utilization aggregate rows. Database scan/index costs are separate.

## Interview questions and answers

1. **What problem does the application solve?** Centralizes resource requests, review, availability and conflict resolution.
2. **Who uses it?** Admin and coordinator accounts; faculty are beneficiaries tracked by profile.
3. **What is a component?** Reusable React UI function that renders from props/state.
4. **What is state?** Local data that triggers rendering when updated, e.g. selected room.
5. **What does useEffect do?** Runs synchronization with external systems after rendering, e.g. notification polling; cleanup clears timers.
6. **What is React Context used for?** Sharing auth state and operations across components.
7. **What is a protected route?** Client navigation guard; actual authorization must also be on the server.
8. **Why Axios?** HTTP client with shared base URL and credential handling.
9. **What is Vite?** Frontend dev server and bundler; proxy connects local API requests.
10. **Why Node.js?** Runs JavaScript on server and supports asynchronous I/O.
11. **What is Express middleware?** Functions in request pipeline that validate, modify or reject requests.
12. **What is REST?** Resource-oriented HTTP API; the project uses JSON and GET/POST/PATCH/DELETE. Cookie sessions mean it is not strictly stateless REST.
13. **401 vs 403?** Missing/invalid authentication vs authenticated but forbidden.
14. **What does 409 mean?** Conflicting state such as a stale room or invalid override.
15. **Why MongoDB?** Document persistence suited to booking and profile metadata; relationships still use ObjectIds.
16. **What is Mongoose?** ODM for schemas, validation, queries and references.
17. **What does populate do?** Fetch referenced documents for convenient application reads.
18. **What is an index?** A data structure to improve query access, with storage/write cost.
19. **Why is an index not enough to prevent overlap?** A unique index can only forbid identical keys; overlapping intervals can differ in both endpoints. Overlap is a range condition, so it needs serialization (here: a per-room lock inside the transaction).
20. **How is overlap detected?** A.start < B.end and A.end > B.start; adjacent intervals do not overlap.
21. **What is a race condition here?** Two approvals for the same room both check "free" and both write. Inside MongoDB transactions this is *write skew*: snapshot isolation lets both commit because they write different documents.
22. **How did you fix concurrent booking?** Each transaction first increments `lockVersion` on the room(s) it will occupy (sorted ids, no deadlock). Two transactions writing the same document conflict, so one aborts; `withTransaction` retries it on a fresh snapshot, where it sees the committed approval and returns 409.
23. **What is a transaction?** A group of database operations committed together or rolled back together.
24. **Why a replica set?** MongoDB multi-document transactions require a replica set or sharded deployment.
25. **What does ACID mean?** Atomicity, consistency, isolation, durability; actual guarantees depend on transaction and deployment configuration.
26. **What does an override do?** Admin approves a conflicting request and displaces a linked existing reservation, offering a replacement.
27. **Why must alternative rooms be revalidated?** They may have been booked since suggestion time.
28. **How is authorization enforced?** Session lookup reloads user, role middleware filters operations, reallocation query also checks coordinator ownership.
29. **Why bcrypt?** Slow salted password hashing resists offline guessing; not reversible encryption.
30. **Why regenerate the session?** Prevent session fixation by creating a new identifier after login.
31. **What is HttpOnly?** Prevents normal JavaScript access to cookie; does not prevent all XSS consequences.
32. **What is SameSite?** Restricts cross-site cookie sending; defense in depth for CSRF.
33. **What is CORS?** Browser-enforced cross-origin response access; not a substitute for authentication or CSRF protection.
34. **What is CSRF?** Causing a logged-in browser to perform unwanted requests; origin checks and SameSite help, but dedicated tokens are still advisable.
35. **Why a Mongo session store?** Sessions persist across process restarts and can be shared by instances.
36. **What is faculty fairness?** Each faculty has 20 credits per calendar month of the event. Credits are charged once when a booking is approved (stored as creditsCharged). An approval that exceeds the quota lowers the advisory priority score by 10 + 5 for every further 5 credits over (min 0). Accounting runs in the approval transaction and serializes per faculty.
37. **Why use a Set for conflicts?** Expected O(1) membership lookup instead of repeated scans or database round trips.
38. **Why use a Map for utilization?** Associate resource IDs with counts and avoid repeated database queries.
39. **What is Manhattan distance?** Absolute coordinate differences summed; used in wing layout heuristic.
40. **Why deterministic tie-breaks?** Repeatable recommendations for equal scores.
41. **Why exclude insufficient capacity before ranking?** Hard constraints should not be overridden by a high soft score.
42. **How does Prophet work here?** It fits weekly seasonality to zero-filled daily totals of synthetic bookings. On a 56-day chronological hold-out it had MAE 7.39 bookings/day vs 8.02 for repeating last week and 11.59 for the mean — evidence it learned the generator's pattern, not real accuracy.
43. **What is data leakage?** Using future information in training. The evaluation splits chronologically (train on earlier days, test on the last 56) and never shuffles, so the test period is unseen.
44. **Why optional AI?** Booking should not depend on forecast or chatbot availability; bounded timeouts limit delays.
45. **What is unit testing?** Test isolated pure behavior, e.g. ranking exclusions and ordering.
46. **What is integration testing?** Verify route/controller/database interactions together.
47. **How did you test double booking?** `tests/integration/concurrency.test.js` fires 20 simultaneous approvals for overlapping requests (different faculty, so nothing else serializes them) against a real replica set and asserts exactly one approval. Removing the room lock makes the test fail.
48. **What is the main scalability issue?** Per-room locks serialize writes for one room (fine for a campus); unpaginated admin lists and the in-memory login limiter would need pagination and a shared store for many users or several API instances.
49. **What is the deployment architecture?** Built frontend served by Express, HTTPS reverse proxy, persistent MongoDB; optional private AI services.
50. **What was actually verified?** Locally: 31 Jest unit, 6 ranking, 75 integration (real MongoDB), 26 forecasting and 65 assistant pytest tests, 18 Vitest component tests and 2 Playwright browser tests in Chrome. npm audit reports 0 vulnerabilities in both packages; pip-audit reports none for the requirement files. Not done: deployment, load testing, real campus data.

## Questions about the audit and hardening work

51. **What was write skew in this project, concretely?** Two admins approving overlapping requests for A-101 at the same moment: each transaction read "no approved booking" from its snapshot and inserted a different approval. Both committed.
52. **Why lock the room document rather than use a unique slot index?** Bookings have arbitrary start/end minutes; enumerating slots would need fixed granularity. Incrementing one field on the room is cheap, covers every write path, and lets MongoDB's write-conflict detection do the serialization.
53. **Why do pending requests not block each other any more?** A request is not a reservation. Previously a pending request made the room look taken, so two coordinators could not both ask, and admins could not choose between them.
54. **What is a "hold"?** A pending reallocation suggestion reserves the suggested room for the displaced booking's interval, so the room cannot be given away while the coordinator decides.
55. **How is double approval prevented?** The approval transaction only acts on a booking whose status is still pending; a second click gets 409 "Booking is already approved" and no second credit charge.
56. **Why was the demand forecast always HIGH?** The old code clipped the predicted daily *count* (≈10–30) into [0,1], so almost every value became 1.0 > 0.7. Levels now compare counts with percentiles of historical days (LOW < P33, HIGH ≥ P80).
57. **Why remove daily_seasonality?** With one data point per day there is no within-day signal; the setting only adds parameters.
58. **Why store the model as JSON instead of pickle?** Unpickling can execute arbitrary code; Prophet's JSON serializer cannot.
59. **How does the assistant avoid hallucinating rooms?** It only recognizes names from the live room list sent by the API, reports unknown names, and takes numbers only from the forecasting service.
60. **Where is the LLM used, and why so little?** Only to suggest a date when the wording is not understood. In testing TinyLlama mapped "christmas day" to today, so its answer is shown as "Did you mean …?" and never used directly.
61. **How is CSRF handled without tokens?** State-changing API calls must carry `X-Requested-With` (a custom header a cross-site form cannot send without a CORS preflight that the server refuses) and, if present, an allowed Origin. Combined with SameSite=Lax cookies.
62. **How do you stop user enumeration at login?** Unknown users still run bcrypt against a dummy hash and get the same 401; the "awaiting approval" message is shown only after a correct password.
63. **How can an admin not lock everyone out?** Self-removal is refused, and removal of the last active admin is refused inside a transaction guarded by a lock document, so two concurrent removals cannot both pass.
64. **How do the tests avoid touching real data?** The harness refuses any database whose name does not end in `_test`, drops it before and after, and the browser tests use separate ports and their own database.
65. **What does the Windows launcher guarantee?** It never starts a second copy of a running service, records PIDs with their start time, and stops only those exact processes; it never deletes containers, volumes or data.

## File map

See `SOURCE_FILE_GUIDE.md` in each archive for responsibilities of source, config and test files. Read files in this order: authentication and routes, booking models and controller, ranking/reallocation, frontend booking and approval screens, analytics, tests.
