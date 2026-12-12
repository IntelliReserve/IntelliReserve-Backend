const { describe, test, before: beforeAll, after: afterAll, beforeEach } = require("node:test");
const { expect } = require("expect");
const h = require("../helpers/testApp");
const { Booking, FacultyProfile } = h.models;

let app, admin, coord, room, other;
beforeAll(async () => { app = await h.setup(); });
afterAll(h.teardown);
beforeEach(async () => {
  await h.reset();
  await h.createUser("admin1", "admin");
  await h.createUser("coordinator1");
  admin = await h.loginAs(app, "admin1", "admin");
  coord = await h.loginAs(app, "coordinator1", "coordinator");
  room = await h.createRoom("A-101");
  other = await h.createRoom("A-102");
});

const create = (body) => coord.post("/api/bookings").send(body);
const approve = id => admin.patch(`/api/bookings/${id}/approve`);

describe("booking validation", () => {
  const date = h.futureDate(20);
  h.each([
    ["missing title", { eventTitle: "" }, /Event title is required/],
    ["bad email", { facultyEmail: "not-an-email" }, /Valid faculty email/],
    ["object as resourceId (operator injection)", { resourceId: { $ne: null } }, /Invalid resourceId/],
    ["object as title", { eventTitle: { $gt: "" } }, /Event title must be text/],
    ["impossible date", { date: "2027-02-30" }, /Date does not exist/],
    ["bad time format", { startTime: "10am" }, /HH:MM/],
    ["end before start", { startTime: "12:00", endTime: "10:00" }, /End time must be after start time/],
    ["attendees above room capacity", { capacity: 61 }, /exceed A-101's capacity/],
    ["over-long description", { eventDescription: "x".repeat(1001) }, /at most 1000/]
  ])("%s -> 400", async (_name, patch, message) => {
    const res = await create(h.bookingBody(room, date, "10:00", "12:00", patch));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(await Booking.countDocuments()).toBe(0);
  });

  test("past slot is rejected", async () => {
    const d = new Date(Date.now() - 86400000);
    const past = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const res = await create(h.bookingBody(room, past, "10:00", "11:00"));
    expect(res.status).toBe(400);
  });

  test("stores expected attendees and normalises the faculty email", async () => {
    const res = await create(h.bookingBody(room, date, "10:00", "12:00", { facultyEmail: "  Test.Kumar@Example.EDU " }));
    expect(res.status).toBe(201);
    expect(res.body.booking).toMatchObject({ status: "pending", expectedAttendees: 30, facultyEmail: "test.kumar@example.edu" });
    expect(res.body.demandNotice).toBeUndefined(); // forecast service is not running in tests
  });
});

describe("overlap semantics (half-open intervals)", () => {
  const date = h.futureDate(21);
  beforeEach(async () => {
    const res = await create(h.bookingBody(room, date, "10:00", "12:00"));
    expect((await approve(res.body.booking._id)).status).toBe(200);
  });
  h.each([
    ["partial overlap at start", "09:00", "10:30", 409],
    ["partial overlap at end", "11:00", "13:00", 409],
    ["identical interval", "10:00", "12:00", 409],
    ["contained interval", "10:30", "11:30", 409],
    ["containing interval", "09:00", "13:00", 409],
    ["adjacent before", "08:00", "10:00", 201],
    ["adjacent after", "12:00", "13:00", 201]
  ])("%s %s-%s -> %i", async (_n, s, e, status) => {
    const res = await create(h.bookingBody(room, date, s, e, { eventTitle: "Second" }));
    expect(res.status).toBe(status);
    if (status === 409) expect(res.body).toMatchObject({ conflict: true, overrideAllowed: true });
  });
  test("a different room at the same time is free", async () => {
    const res = await create(h.bookingBody(other, date, "10:00", "12:00"));
    expect(res.status).toBe(201);
  });
  test("availability endpoints agree with the booking check", async () => {
    const one = await coord.get(`/api/resources/${room._id}/availability`).query({ date, startTime: "11:00", endTime: "11:30" });
    expect(one.body).toMatchObject({ available: false, reason: "booked" });
    const adj = await coord.get(`/api/resources/${room._id}/availability`).query({ date, startTime: "12:00", endTime: "13:00" });
    expect(adj.body.available).toBe(true);
    const bulk = await coord.get("/api/resources/availability/bulk").query({ date, startTime: "11:00", endTime: "11:30" });
    expect(bulk.body.find(r => r.name === "A-101").available).toBe(false);
    expect(bulk.body.find(r => r.name === "A-102").available).toBe(true);
  });
});

describe("approval and rejection", () => {
  const date = h.futureDate(22);
  test("overlapping PENDING requests do not block each other; the first approval wins", async () => {
    const a = await create(h.bookingBody(room, date, "10:00", "12:00", { eventTitle: "A" }));
    const b = await create(h.bookingBody(room, date, "11:00", "13:00", { eventTitle: "B" }));
    expect(a.status).toBe(201);
    expect(b.status).toBe(201); // pending requests do not occupy the room
    expect((await approve(a.body.booking._id)).status).toBe(200);
    const second = await approve(b.body.booking._id);
    expect(second.status).toBe(409);
    expect(second.body.message).toMatch(/no longer available/);
    expect(await Booking.countDocuments({ status: "approved" })).toBe(1);
    // The admin can still reject the losing request; the approved booking is untouched.
    expect((await admin.patch(`/api/bookings/${b.body.booking._id}/reject`).send({ reason: "Taken" })).status).toBe(200);
    expect((await Booking.findById(a.body.booking._id)).status).toBe("approved");
  });

  test("repeated approval and approval after rejection are refused", async () => {
    const a = await create(h.bookingBody(room, date, "10:00", "12:00"));
    const id = a.body.booking._id;
    expect((await approve(id)).status).toBe(200);
    const again = await approve(id);
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/already approved/);
    const rej = await admin.patch(`/api/bookings/${id}/reject`).send({});
    expect(rej.status).toBe(409);
    expect((await Booking.findById(id)).status).toBe("approved");
  });

  test("rejecting an override request leaves the original booking approved", async () => {
    const a = await create(h.bookingBody(room, date, "10:00", "12:00"));
    await approve(a.body.booking._id);
    const o = await create(h.bookingBody(room, date, "11:00", "13:00", { eventTitle: "AI", overrideRequested: true, conflictReason: "Guest lecture" }));
    expect(o.status).toBe(201);
    expect(o.body.booking).toMatchObject({ isConflict: true, overriddenBooking: a.body.booking._id });
    expect((await admin.patch(`/api/bookings/${o.body.booking._id}/reject`).send({ reason: "No" })).status).toBe(200);
    expect((await Booking.findById(a.body.booking._id)).status).toBe("approved");
    expect((await Booking.findById(o.body.booking._id)).status).toBe("rejected");
  });

  test("override requires a non-empty reason", async () => {
    const a = await create(h.bookingBody(room, date, "10:00", "12:00"));
    await approve(a.body.booking._id);
    const o = await create(h.bookingBody(room, date, "11:00", "13:00", { overrideRequested: true, conflictReason: "   " }));
    expect(o.status).toBe(400);
    expect(o.body.message).toMatch(/Override reason required/);
  });

  test("an override whose original booking is gone is approved as a normal request", async () => {
    const a = await create(h.bookingBody(room, date, "10:00", "12:00"));
    await approve(a.body.booking._id);
    const o = await create(h.bookingBody(room, date, "11:00", "13:00", { overrideRequested: true, conflictReason: "Exam" }));
    await Booking.updateOne({ _id: a.body.booking._id }, { status: "rejected" }); // original cancelled out of band
    const res = await approve(o.body.booking._id);
    expect(res.status).toBe(200);
    expect(res.body.type).toBeUndefined();
    expect(res.body.booking.status).toBe("approved");
  });

  test("unknown and malformed ids", async () => {
    expect((await approve("0123456789abcdef01234567")).status).toBe(404);
    expect((await approve("not-an-id")).status).toBe(400);
    expect((await admin.patch("/api/bookings/0123456789abcdef01234567/reject").send({})).status).toBe(404);
  });
});

describe("faculty credits and priority (quota = 20 credits per calendar month of the event)", () => {
  test("credits are charged once at approval to the month of the booking", async () => {
    const date = h.futureDate(23);
    const month = date.slice(0, 7);
    const a = await create(h.bookingBody(room, date, "10:00", "12:00"));
    let profile = await coord.get("/api/bookings/faculty/test.kumar@example.edu").query({ month });
    expect(profile.body).toMatchObject({ monthlyQuota: 20, priorityScore: 100, approvedCredits: 0, pendingCredits: 1, month });
    expect((await approve(a.body.booking._id)).status).toBe(200);
    profile = await coord.get("/api/bookings/faculty/test.kumar@example.edu").query({ month });
    expect(profile.body).toMatchObject({ approvedCredits: 1, usedCredits: 1, pendingCredits: 0, priorityScore: 100 });
    // A different month is unaffected.
    const later = new Date(Number(month.slice(0, 4)), Number(month.slice(5)) + 1, 1);
    const otherMonth = `${later.getFullYear()}-${String(later.getMonth() + 1).padStart(2, "0")}`;
    const p2 = await coord.get("/api/bookings/faculty/test.kumar@example.edu").query({ month: otherMonth });
    expect(p2.body.approvedCredits).toBe(0);
    expect((await Booking.findById(a.body.booking._id)).creditsCharged).toBe(1);
  });

  test("exceeding the quota applies the documented penalty exactly once per approval", async () => {
    const date = h.futureDate(24);
    await FacultyProfile.create({ email: "test.kumar@example.edu", name: "Dr. Test Kumar", monthlyQuota: 2 });
    const ids = [];
    for (const [s, e] of [["08:00", "09:00"], ["09:00", "10:00"], ["10:00", "11:00"], ["11:00", "12:00"]]) {
      ids.push((await create(h.bookingBody(room, date, s, e))).body.booking._id);
    }
    const scores = [];
    for (const id of ids) {
      const res = await approve(id);
      expect(res.status).toBe(200);
      scores.push(res.body.booking.priorityScoreAtBooking);
    }
    // used 0→1 (ok), 1→2 (ok), 2→3 excess 1: -10, 3→4 excess 2: -10
    expect(scores).toEqual([100, 100, 90, 80]);
    expect((await FacultyProfile.findOne({ email: "test.kumar@example.edu" })).priorityScore).toBe(80);
    // Repeated approval of an already-approved booking changes nothing.
    await approve(ids[3]);
    expect((await FacultyProfile.findOne({ email: "test.kumar@example.edu" })).priorityScore).toBe(80);
  });

  test("rejected and pending bookings do not count as used credits", async () => {
    const date = h.futureDate(25);
    const a = await create(h.bookingBody(room, date, "10:00", "11:00"));
    await create(h.bookingBody(other, date, "10:00", "11:00"));
    await admin.patch(`/api/bookings/${a.body.booking._id}/reject`).send({});
    const p = await coord.get("/api/bookings/faculty/test.kumar@example.edu").query({ month: date.slice(0, 7) });
    expect(p.body).toMatchObject({ approvedCredits: 0, pendingCredits: 1 });
  });

  test("month parameter is validated", async () => {
    const res = await coord.get("/api/bookings/faculty/test.kumar@example.edu").query({ month: "2026-13" });
    expect(res.status).toBe(400);
  });
});

describe("listing", () => {
  test("coordinators only see their own bookings", async () => {
    await h.createUser("coordinator2");
    const coord2 = await h.loginAs(app, "coordinator2", "coordinator");
    await create(h.bookingBody(room, h.futureDate(26), "10:00", "11:00"));
    expect((await coord.get("/api/bookings/my")).body).toHaveLength(1);
    expect((await coord2.get("/api/bookings/my")).body).toHaveLength(0);
  });
});
