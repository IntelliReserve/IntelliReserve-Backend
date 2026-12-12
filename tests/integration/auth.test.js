const { describe, test, before, after, beforeEach } = require("node:test");
const { expect } = require("expect");
const request = require("supertest");
const h = require("../helpers/testApp");
const { User } = h.models;

let app;
before(async () => { app = await h.setup(); });
after(h.teardown);
beforeEach(async () => {
  await h.reset();
  await h.createUser("admin1", "admin");
  await h.createUser("coordinator1");
});

describe("login", () => {
  test("success returns userId; session cookie is HttpOnly and SameSite=Lax", async () => {
    const res = await h.agent(app).post("/api/auth/login").send({ username: "admin1", password: h.PASSWORD, role: "admin" });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: "admin1", role: "admin" });
    expect(res.body.user.userId).toMatch(/^[a-f0-9]{24}$/);
    const cookie = res.headers["set-cookie"].join(";");
    expect(cookie).toMatch(/ir\.sid=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(res.body).not.toHaveProperty("user.password");
  });

  test("wrong password, wrong role and unknown user give the same 401", async () => {
    const a = h.agent(app);
    const bodies = [
      { username: "admin1", password: "wrong-password-123", role: "admin" },
      { username: "admin1", password: h.PASSWORD, role: "coordinator" },
      { username: "nobody", password: h.PASSWORD, role: "admin" }
    ];
    for (const b of bodies) {
      const res = await a.post("/api/auth/login").send(b);
      expect(res.status).toBe(401);
      expect(res.body.message).toBe("Invalid credentials");
    }
  });

  test("operator objects in credentials are rejected (NoSQL injection)", async () => {
    const res = await h.agent(app).post("/api/auth/login").send({ username: { $ne: null }, password: { $ne: null }, role: "admin" });
    expect(res.status).toBe(400);
  });

  test("pending admin request: correct password gets 403, wrong password gets 401 (no status leak)", async () => {
    const req = await h.agent(app).post("/api/auth/admin/request").send({ username: "newadmin", password: h.PASSWORD });
    expect(req.status).toBe(201);
    expect(req.body.message).toMatch(/request submitted/i);
    expect(req.body.user.status).toBe("disabled");
    const wrong = await h.agent(app).post("/api/auth/login").send({ username: "newadmin", password: "not-the-password", role: "admin" });
    expect(wrong.status).toBe(401);
    const right = await h.agent(app).post("/api/auth/login").send({ username: "newadmin", password: h.PASSWORD, role: "admin" });
    expect(right.status).toBe(403);
    expect(right.body.message).toMatch(/awaiting approval/);
  });

  test("public admin request cannot self-assign an active coordinator or admin account", async () => {
    const res = await h.agent(app).post("/api/auth/admin/request").send({ username: "sneaky", password: h.PASSWORD, role: "coordinator", status: "active" });
    expect(res.status).toBe(201);
    const u = await User.findOne({ username: "sneaky" });
    expect(u).toMatchObject({ role: "admin", status: "disabled" });
  });

  test("rate limiting: 5 failures for one account from one client → 429, even with the right password", async () => {
    const a = h.agent(app);
    for (let i = 0; i < 5; i++) expect((await a.post("/api/auth/login").send({ username: "coordinator1", password: "bad-password-xx", role: "coordinator" })).status).toBe(401);
    const blocked = await a.post("/api/auth/login").send({ username: "coordinator1", password: h.PASSWORD, role: "coordinator" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
    // Another account is not affected.
    expect((await a.post("/api/auth/login").send({ username: "admin1", password: h.PASSWORD, role: "admin" })).status).toBe(200);
  });

  test("password policy on registration", async () => {
    const admin = await h.loginAs(app, "admin1", "admin");
    expect((await admin.post("/api/auth/register").send({ username: "c2", password: "short" })).status).toBe(400);
    expect((await admin.post("/api/auth/register").send({ username: "bad name!", password: h.PASSWORD })).status).toBe(400);
    expect((await admin.post("/api/auth/register").send({ username: "c2x", password: "é".repeat(40) })).status).toBe(400); // 80 bytes > 72
    const ok = await admin.post("/api/auth/register").send({ username: "coordinator2", password: h.PASSWORD });
    expect(ok.status).toBe(201);
    const stored = await User.findOne({ username: "coordinator2" });
    expect(stored.password).toMatch(/^\$2[aby]\$12\$/); // bcrypt, cost 12
    expect((await admin.post("/api/auth/register").send({ username: "coordinator2", password: h.PASSWORD })).status).toBe(400);
  });

  test("logout destroys the session", async () => {
    const a = await h.loginAs(app, "coordinator1", "coordinator");
    expect((await a.get("/api/auth/me")).status).toBe(200);
    expect((await a.post("/api/auth/logout")).status).toBe(200);
    expect((await a.get("/api/auth/me")).status).toBe(401);
  });

  test("a deleted or disabled user loses access immediately", async () => {
    const a = await h.loginAs(app, "coordinator1", "coordinator");
    await User.updateOne({ username: "coordinator1" }, { status: "disabled" });
    expect((await a.get("/api/bookings/my")).status).toBe(401);
  });
});

describe("CSRF and origin protection", () => {
  test("state-changing request without the anti-CSRF header is refused", async () => {
    const res = await request(app).post("/api/auth/login").send({ username: "admin1", password: h.PASSWORD, role: "admin" });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/anti-CSRF/);
  });
  test("cross-origin state-changing request is refused", async () => {
    const res = await h.agent(app).post("/api/auth/login").set("Origin", "https://evil.example").send({ username: "admin1", password: h.PASSWORD, role: "admin" });
    expect(res.status).toBe(403);
  });
  test("CORS does not grant credentials to unknown origins", async () => {
    const res = await request(app).options("/api/auth/login").set("Origin", "https://evil.example").set("Access-Control-Request-Method", "POST");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const ok = await request(app).options("/api/auth/login").set("Origin", h.ORIGIN).set("Access-Control-Request-Method", "POST");
    expect(ok.headers["access-control-allow-origin"]).toBe(h.ORIGIN);
  });
  test("security headers and malformed JSON", async () => {
    const res = await h.agent(app).post("/api/auth/login").set("Content-Type", "application/json").send("{bad json");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: "Invalid request" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("authorization matrix", () => {
  const id = "0123456789abcdef01234567";
  const adminOnly = [
    ["get", "/api/bookings"], ["get", "/api/bookings/pending"], ["patch", `/api/bookings/${id}/approve`], ["patch", `/api/bookings/${id}/reject`],
    ["post", "/api/reallocation/send"], ["get", "/api/auth/coordinators"], ["post", "/api/auth/register"], ["delete", `/api/auth/coordinator/${id}`],
    ["get", "/api/auth/admin/active"], ["get", "/api/auth/admin/pending"], ["patch", `/api/auth/admin/${id}/approve`], ["delete", `/api/auth/admin/${id}/reject`],
    ["patch", `/api/auth/admin/${id}/disable`], ["delete", `/api/auth/admin/${id}/remove`], ["get", "/api/admin/analytics/history"], ["get", "/api/admin/analytics/forecast"], ["get", "/api/admin/stats"]
  ];
  const coordinatorOnly = [
    ["post", "/api/bookings"], ["get", "/api/bookings/my"], ["get", "/api/bookings/availability"], ["get", "/api/bookings/faculty/a@b.co"], ["get", "/api/bookings/fairness-stats"],
    ["get", "/api/resources"], ["get", `/api/resources/${id}/availability`], ["get", "/api/resources/availability/bulk"],
    ["patch", `/api/reallocation/accept/${id}`], ["patch", `/api/reallocation/reject/${id}`], ["get", "/api/reallocation/my"]
  ];
  const authenticated = [["post", "/api/ai/chat"], ["get", "/api/ai/chat/health"], ["get", "/api/auth/me"], ["post", "/api/auth/logout"]];

  test("unauthenticated requests get 401 everywhere", async () => {
    const a = h.agent(app);
    for (const [m, p] of [...adminOnly, ...coordinatorOnly, ...authenticated]) {
      const res = await a[m](p).send({});
      expect([m, p, res.status]).toEqual([m, p, 401]);
    }
  });
  test("coordinators get 403 on admin endpoints", async () => {
    const c = await h.loginAs(app, "coordinator1", "coordinator");
    for (const [m, p] of adminOnly) {
      const res = await c[m](p).send({});
      expect([m, p, res.status]).toEqual([m, p, 403]);
    }
  });
  test("admins get 403 on coordinator endpoints", async () => {
    const a = await h.loginAs(app, "admin1", "admin");
    for (const [m, p] of coordinatorOnly) {
      const res = await a[m](p).send({});
      expect([m, p, res.status]).toEqual([m, p, 403]);
    }
  });
  test("unknown API route returns JSON 404", async () => {
    const res = await request(app).get("/api/does-not-exist");
    expect(res.status).toBe(404);
  });
});

describe("admin account management", () => {
  test("an admin cannot remove or disable themselves", async () => {
    const a = await h.loginAs(app, "admin1", "admin");
    const me = (await a.get("/api/auth/me")).body.user.userId;
    expect((await a.delete(`/api/auth/admin/${me}/remove`)).status).toBe(400);
    expect((await a.patch(`/api/auth/admin/${me}/disable`)).status).toBe(400);
    expect(await User.countDocuments({ role: "admin", status: "active" })).toBe(1);
  });

  test("approve, reject and remove admin requests", async () => {
    const a = await h.loginAs(app, "admin1", "admin");
    await h.agent(app).post("/api/auth/admin/request").send({ username: "pending1", password: h.PASSWORD });
    await h.agent(app).post("/api/auth/admin/request").send({ username: "pending2", password: h.PASSWORD });
    const p1 = await User.findOne({ username: "pending1" });
    const p2 = await User.findOne({ username: "pending2" });
    expect((await a.patch(`/api/auth/admin/${p1._id}/approve`)).status).toBe(200);
    expect((await a.patch(`/api/auth/admin/${p1._id}/approve`)).status).toBe(404); // already active
    expect((await a.delete(`/api/auth/admin/${p2._id}/reject`)).status).toBe(200);
    expect(await User.exists({ username: "pending2" })).toBeNull();
    // Reject endpoint never deletes an active admin.
    expect((await a.delete(`/api/auth/admin/${p1._id}/reject`)).status).toBe(404);
    expect((await a.delete(`/api/auth/admin/${p1._id}/remove`)).status).toBe(200);
  });

  test("two admins removing each other concurrently can never leave zero active admins", async () => {
    for (let round = 0; round < 6; round++) {
      await User.deleteMany({ role: "admin" });
      await h.createUser("adminA", "admin");
      await h.createUser("adminB", "admin");
      require("../../src/routes/auth").loginLimiter.reset();
      const a = await h.loginAs(app, "adminA", "admin");
      const b = await h.loginAs(app, "adminB", "admin");
      const [ua, ub] = await Promise.all([User.findOne({ username: "adminA" }), User.findOne({ username: "adminB" })]);
      const results = await Promise.all([a.delete(`/api/auth/admin/${ub._id}/remove`), b.delete(`/api/auth/admin/${ua._id}/remove`)]);
      expect(await User.countDocuments({ role: "admin", status: "active" })).toBeGreaterThanOrEqual(1);
      // The loser either hits the last-admin guard (409) or has already lost its own account (401).
      expect(results.map(r => r.status).sort()).toEqual(expect.arrayContaining([200]));
      expect(results.filter(r => r.status === 200)).toHaveLength(1);
    }
  });

  test("malformed ids are 400, not 500", async () => {
    const a = await h.loginAs(app, "admin1", "admin");
    expect((await a.patch("/api/auth/admin/xyz/approve")).status).toBe(400);
    expect((await a.delete("/api/auth/coordinator/xyz")).status).toBe(400);
  });
});
