/**
 * Real concurrent requests against a MongoDB replica set. Each scenario fires
 * requests at the same instant (Promise.all over HTTP) and asserts on the
 * committed database state, repeated several times to exercise interleavings.
 */
const { describe, test, before, after, beforeEach } = require("node:test");
const { expect } = require("expect");
const h = require("../helpers/testApp");
const { Booking, FacultyProfile, ReallocationRequest } = h.models;

const ROUNDS = Number(process.env.CONCURRENCY_ROUNDS || 8);
let app, admins, coord, coord2, room, hallB;

before(async () => { app = await h.setup(); });
after(h.teardown);
beforeEach(async () => {
  await h.reset();
  for (const n of ["admin1", "admin2", "admin3"]) await h.createUser(n, "admin");
  await h.createUser("coordinator1");
  await h.createUser("coordinator2");
  admins = await Promise.all(["admin1", "admin2", "admin3"].map(n => h.loginAs(app, n, "admin")));
  coord = await h.loginAs(app, "coordinator1", "coordinator");
  coord2 = await h.loginAs(app, "coordinator2", "coordinator");
  room = await h.createRoom("A-101");
  hallB = await h.createRoom("A-102");
});

/** Assert no two approved bookings overlap in any room. */
async function assertNoDoubleBooking() {
  const approved = await Booking.find({ status: "approved" }).sort({ resource: 1, startTime: 1 }).lean();
  for (let i = 1; i < approved.length; i++) {
    const a = approved[i - 1], b = approved[i];
    if (String(a.resource) === String(b.resource)) expect(b.startTime >= a.endTime).toBe(true);
  }
}

describe("concurrent approvals", () => {
  test("overlapping pending requests approved simultaneously by different admins: exactly one wins", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const date = h.futureDate(30 + round);
      const ids = [];
      for (const [s, e] of [["10:00", "12:00"], ["11:00", "13:00"], ["09:30", "10:30"]]) {
        const res = await coord.post("/api/bookings").send(h.bookingBody(room, date, s, e, { eventTitle: `R${round}-${s}`, facultyEmail: `faculty${ids.length}@example.edu` }));
        expect(res.status).toBe(201);
        ids.push(res.body.booking._id);
      }
      const results = await Promise.all(ids.map((id, i) => admins[i].patch(`/api/bookings/${id}/approve`)));
      const codes = results.map(r => r.status).sort();
      // 10-12 overlaps both others; 11-13 and 9:30-10:30 do not overlap each other.
      // Valid outcomes: {10-12} alone, or {11-13, 9:30-10:30}. Never an overlapping pair.
      expect(codes.every(c => c === 200 || c === 409)).toBe(true);
      expect(codes).toContain(200);
      await assertNoDoubleBooking();
    }
  });

  test("the same request approved by three admins at once is applied exactly once", async () => {
    await FacultyProfile.create({ email: "test.kumar@example.edu", name: "Dr. Test Kumar", monthlyQuota: 0 });
    for (let round = 0; round < ROUNDS; round++) {
      const res = await coord.post("/api/bookings").send(h.bookingBody(room, h.futureDate(30), `${String(8 + round).padStart(2, "0")}:00`, `${String(8 + round).padStart(2, "0")}:30`));
      const results = await Promise.all(admins.map(a => a.patch(`/api/bookings/${res.body.booking._id}/approve`)));
      expect(results.filter(r => r.status === 200)).toHaveLength(1);
      expect(results.filter(r => r.status === 409)).toHaveLength(2);
    }
    // Quota 0: every approval exceeds it. Penalties: excess 1..ROUNDS → 10 each while excess < 5, then 15...
    let expected = 100;
    for (let excess = 1; excess <= ROUNDS; excess++) expected = Math.max(0, expected - (10 + Math.floor(excess / 5) * 5));
    expect((await FacultyProfile.findOne({ email: "test.kumar@example.edu" })).priorityScore).toBe(expected);
  });

  test("concurrent approvals for one faculty in different rooms compute the quota from committed totals", async () => {
    await FacultyProfile.create({ email: "test.kumar@example.edu", name: "Dr. Test Kumar", monthlyQuota: 2 });
    const rooms = [room, hallB, await h.createRoom("A-103"), await h.createRoom("A-104")];
    const date = h.futureDate(31);
    const ids = [];
    for (const r of rooms) ids.push((await coord.post("/api/bookings").send(h.bookingBody(r, date, "10:00", "11:00"))).body.booking._id);
    const results = await Promise.all(ids.map((id, i) => admins[i % 3].patch(`/api/bookings/${id}/approve`)));
    expect(results.every(r => r.status === 200)).toBe(true);
    // Serialized by the profile lock: the 3rd and 4th approvals each exceed by 1 and 2 → -10, -10.
    const snapshots = results.map(r => r.body.booking.priorityScoreAtBooking).sort((a, b) => b - a);
    expect(snapshots).toEqual([100, 100, 90, 80]);
    expect((await FacultyProfile.findOne({ email: "test.kumar@example.edu" })).priorityScore).toBe(80);
  });

  test("approval racing a reallocation acceptance into the same room never double-books", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await Booking.deleteMany({});
      await ReallocationRequest.deleteMany({});
      const date = h.futureDate(40 + round);
      // coordinator1's booking in A-101, displaced by coordinator2's override; suggestion: A-102.
      const original = await coord.post("/api/bookings").send(h.bookingBody(room, date, "10:00", "12:00"));
      await admins[0].patch(`/api/bookings/${original.body.booking._id}/approve`);
      const override = await coord2.post("/api/bookings").send(h.bookingBody(room, date, "11:00", "13:00", { eventTitle: "AI", facultyEmail: "ravi@example.edu", overrideRequested: true, conflictReason: "Exam" }));
      const sent = await admins[0].post("/api/reallocation/send").send({ bookingId: original.body.booking._id, overrideBookingId: override.body.booking._id, hallId: String(hallB._id) });
      expect(sent.status).toBe(201);
      // Meanwhile coordinator2 requests A-102 for the same time (allowed: pending does not occupy).
      // The hold makes creation refuse it, so create it directly as a pending request to race the approval.
      const competitor = await Booking.create({ coordinator: (await h.models.User.findOne({ username: "coordinator2" }))._id, facultyName: "X", facultyEmail: "x@example.edu", eventTitle: "Competitor", resource: hallB._id, startTime: new Date(`${date}T10:00`), endTime: new Date(`${date}T12:00`) });
      const [accept, approve] = await Promise.all([
        coord.patch(`/api/reallocation/accept/${sent.body.request._id}`),
        admins[1].patch(`/api/bookings/${competitor._id}/approve`)
      ]);
      expect(accept.status).toBe(200);           // the hold guarantees the displaced coordinator's room
      expect(approve.status).toBe(409);
      await assertNoDoubleBooking();
    }
  });

  test("two admins sending different suggestions for the same override: one succeeds, nothing duplicated", async () => {
    const hallC = await h.createRoom("A-103");
    for (let round = 0; round < ROUNDS; round++) {
      await Booking.deleteMany({});
      await ReallocationRequest.deleteMany({});
      const date = h.futureDate(50 + round);
      const original = await coord.post("/api/bookings").send(h.bookingBody(room, date, "10:00", "12:00"));
      await admins[0].patch(`/api/bookings/${original.body.booking._id}/approve`);
      const override = await coord2.post("/api/bookings").send(h.bookingBody(room, date, "11:00", "13:00", { facultyEmail: "ravi@example.edu", overrideRequested: true, conflictReason: "Exam" }));
      const body = hall => ({ bookingId: original.body.booking._id, overrideBookingId: override.body.booking._id, hallId: String(hall._id) });
      const results = await Promise.all([admins[0].post("/api/reallocation/send").send(body(hallB)), admins[1].post("/api/reallocation/send").send(body(hallC))]);
      expect(results.map(r => r.status).sort()).toEqual([201, 409]);
      expect(await ReallocationRequest.countDocuments({ status: "pending" })).toBe(1);
      expect(await Booking.countDocuments({ status: "approved" })).toBe(1);
      expect(await Booking.countDocuments({ status: "reallocation_pending" })).toBe(1);
    }
  });

  test("double-clicked accept applies once", async () => {
    const date = h.futureDate(60);
    const original = await coord.post("/api/bookings").send(h.bookingBody(room, date, "10:00", "12:00"));
    await admins[0].patch(`/api/bookings/${original.body.booking._id}/approve`);
    const override = await coord2.post("/api/bookings").send(h.bookingBody(room, date, "11:00", "13:00", { facultyEmail: "ravi@example.edu", overrideRequested: true, conflictReason: "Exam" }));
    const sent = await admins[0].post("/api/reallocation/send").send({ bookingId: original.body.booking._id, overrideBookingId: override.body.booking._id, hallId: String(hallB._id) });
    const results = await Promise.all([1, 2, 3].map(() => coord.patch(`/api/reallocation/accept/${sent.body.request._id}`)));
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
    expect(await Booking.countDocuments()).toBe(2);
    expect(await Booking.countDocuments({ status: "approved" })).toBe(2);
    await assertNoDoubleBooking();
  });
});
