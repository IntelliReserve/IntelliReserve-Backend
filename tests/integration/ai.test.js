/**
 * AI proxies: behaviour when the optional Python services are down, slow or
 * up (simulated with small local HTTP stubs — the real services have their own
 * Python tests). Verifies the API never hangs, labels failures clearly, and
 * sends the chat service only real, active room names.
 */
const { describe, test, before, after, beforeEach } = require("node:test");
const { expect } = require("expect");
const http = require("node:http");
const h = require("../helpers/testApp");

let app, admin, coord;
const servers = [];
function stub(handler) {
  return new Promise(resolve => {
    const s = http.createServer(handler).listen(0, "127.0.0.1", () => { servers.push(s); resolve(`http://127.0.0.1:${s.address().port}`); });
  });
}
const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };

before(async () => { app = await h.setup(); });
after(async () => { servers.forEach(s => s.close()); await h.teardown(); });
beforeEach(async () => {
  await h.reset();
  process.env.CHAT_URL = "http://127.0.0.1:59999";
  process.env.FORECAST_URL = "http://127.0.0.1:59998";
  await h.createUser("admin1", "admin");
  await h.createUser("coordinator1");
  admin = await h.loginAs(app, "admin1", "admin");
  coord = await h.loginAs(app, "coordinator1", "coordinator");
});

describe("chat proxy", () => {
  test("service down → 503 with a clear message and available:false", async () => {
    const res = await coord.post("/api/ai/chat").send({ message: "Hello" });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ available: false });
    expect(res.body.reply).toMatch(/offline/);
    const health = await coord.get("/api/ai/chat/health");
    expect(health.body.available).toBe(false);
  });

  test("validates the message", async () => {
    expect((await coord.post("/api/ai/chat").send({ message: "" })).status).toBe(400);
    expect((await coord.post("/api/ai/chat").send({ message: { $gt: "" } })).status).toBe(400);
    expect((await coord.post("/api/ai/chat").send({ message: "x".repeat(1001) })).status).toBe(400);
  });

  test("forwards active rooms only and relays the reply", async () => {
    await h.createRoom("A-101");
    await h.createRoom("B-202", { block: "Academic Block 2", isActive: false });
    let received;
    process.env.CHAT_URL = await stub((req, res) => {
      let data = "";
      req.on("data", c => (data += c));
      req.on("end", () => { received = JSON.parse(data); json(res, 200, { reply: "ok", intent: "help" }); });
    });
    const res = await coord.post("/api/ai/chat").send({ message: "  help  " });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reply: "ok", available: true });
    expect(received.message).toBe("help");
    expect(received.resources.map(r => r.name)).toEqual(["A-101"]);
    expect(received.resources[0]).not.toHaveProperty("_id");
  });

  test("slow service → timeout message, not a hang", async () => {
    process.env.CHAT_TIMEOUT_MS = "300";
    process.env.CHAT_URL = await stub(() => { /* never answers */ });
    const res = await coord.post("/api/ai/chat").send({ message: "Hello" });
    expect(res.status).toBe(503);
    expect(res.body.reply).toMatch(/too long/);
    delete process.env.CHAT_TIMEOUT_MS;
  });
});

describe("analytics and forecasts", () => {
  test("forecast service down → 503 with explanation; history still returns real data", async () => {
    const f = await admin.get("/api/admin/analytics/forecast");
    expect(f.status).toBe(503);
    expect(f.body).toMatchObject({ serviceAvailable: false });
    const hist = await admin.get("/api/admin/analytics/history");
    expect(hist.status).toBe(200);
    expect(hist.body).toMatchObject({ syntheticAvailable: false, monthlyCountsSource: "synthetic", actualMonthlyCounts: [] });
  });

  test("forecast service up → proxied; days validated", async () => {
    process.env.FORECAST_URL = await stub((req, res) => {
      if (req.url.startsWith("/api/ai/forecast")) return json(res, 200, { data_source: "synthetic", forecast: [{ date: "2027-01-01", predicted_bookings: 12, level: "MEDIUM" }] });
      if (req.url.startsWith("/api/ai/history")) return json(res, 200, { data_source: "synthetic", months: [{ month: "2026-01", bookings: 400 }] });
      return json(res, 404, {});
    });
    const f = await admin.get("/api/admin/analytics/forecast").query({ days: 30 });
    expect(f.status).toBe(200);
    expect(f.body.data_source).toBe("synthetic");
    expect((await admin.get("/api/admin/analytics/forecast").query({ days: 1000 })).status).toBe(400);
    const hist = await admin.get("/api/admin/analytics/history");
    expect(hist.body).toMatchObject({ syntheticAvailable: true, monthlyCounts: [{ month: "2026-01", bookings: 400 }] });
  });

  test("high-demand notice is advisory and does not replace the submission message", async () => {
    process.env.FORECAST_URL = await stub((req, res) => json(res, 200, { date: "x", predicted_bookings: 30, demand_level: "HIGH" }));
    const room = await h.createRoom("A-101");
    const res = await coord.post("/api/bookings").send(h.bookingBody(room, h.futureDate(30), "10:00", "11:00"));
    expect(res.status).toBe(201);
    expect(res.body.message).toMatch(/pending admin approval/);
    expect(res.body.demandNotice).toMatchObject({ level: "HIGH" });
    expect(res.body.demandNotice.message).toMatch(/synthetic/);
  });

  test("dashboard stats are computed from the database", async () => {
    await h.createRoom("A-101");
    const res = await admin.get("/api/admin/stats");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ coordinators: 1, activeAdmins: 1, activeResources: 1, pendingBookings: 0 });
  });
});
