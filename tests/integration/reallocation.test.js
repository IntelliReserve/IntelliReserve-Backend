const { describe, test, before, after, beforeEach } = require("node:test");
const { expect } = require("expect");
const h = require("../helpers/testApp");
const { Booking, FacultyProfile, ReallocationRequest, Resource } = h.models;

let app, admin, coord1, coord2, rooms;
before(async () => { app = await h.setup(); });
after(h.teardown);
beforeEach(async () => {
  await h.reset();
  await h.createUser("admin1", "admin");
  await h.createUser("coordinator1");
  await h.createUser("coordinator2");
  admin = await h.loginAs(app, "admin1", "admin");
  coord1 = await h.loginAs(app, "coordinator1", "coordinator");
  coord2 = await h.loginAs(app, "coordinator2", "coordinator");
  rooms = {};
  for (const n of ["A-101", "A-102", "A-103", "A-104"]) rooms[n] = await h.createRoom(n);
});

/** Reproduces the manually verified scenario with a dynamic future date. */
async function overrideScenario(date) {
  const original = await coord1.post("/api/bookings").send(h.bookingBody(rooms["A-101"], date, "10:00", "12:00", {
    eventTitle: "Coding Workshop", facultyName: "Dr. Test Kumar", facultyEmail: "test.kumar@example.edu", capacity: 30
  }));
  expect(original.status).toBe(201);
  expect((await admin.patch(`/api/bookings/${original.body.booking._id}/approve`)).status).toBe(200);
  const conflict = await coord2.post("/api/bookings").send(h.bookingBody(rooms["A-101"], date, "11:00", "13:00", {
    eventTitle: "AI", facultyName: "Dr. Test Ravi", facultyEmail: "test.ravi@example.edu", capacity: 30
  }));
  expect(conflict.status).toBe(409);
  expect(conflict.body).toMatchObject({ conflict: true, overrideAllowed: true });
  const override = await coord2.post("/api/bookings").send(h.bookingBody(rooms["A-101"], date, "11:00", "13:00", {
    eventTitle: "AI", facultyName: "Dr. Test Ravi", facultyEmail: "test.ravi@example.edu", capacity: 30,
    overrideRequested: true, conflictReason: "Department seminar with external speaker"
  }));
  expect(override.status).toBe(201);
  return { originalId: original.body.booking._id, overrideId: override.body.booking._id };
}

describe("override and reallocation (manual scenario)", () => {
  test("ranked alternatives, suggestion, acceptance: both bookings approved", async () => {
    const date = h.futureDate(45);
    const { originalId, overrideId } = await overrideScenario(date);

    const preview = await admin.patch(`/api/bookings/${overrideId}/approve`);
    expect(preview.status).toBe(200);
    expect(preview.body.type).toBe("reallocation");
    // Same ranking as observed manually: A-102 85%, A-103 80%, A-104 77.5%
    expect(preview.body.suggestions.map(s => [s.hall.name, Math.round(s.score * 1000) / 10])).toEqual([["A-102", 85], ["A-103", 80], ["A-104", 77.5]]);
    // Preview changes nothing.
    expect((await Booking.findById(overrideId)).status).toBe("pending");
    expect((await Booking.findById(originalId)).status).toBe("approved");

    const sent = await admin.post("/api/reallocation/send").send({ bookingId: originalId, overrideBookingId: overrideId, hallId: String(rooms["A-102"]._id) });
    expect(sent.status).toBe(201);
    expect((await Booking.findById(originalId)).status).toBe("reallocation_pending");
    expect((await Booking.findById(overrideId)).status).toBe("approved");

    // The displaced booking is still visible to its coordinator, with its status.
    const mine = await coord1.get("/api/bookings/my");
    expect(mine.body.find(b => b._id === originalId).status).toBe("reallocation_pending");
    const notes = await coord1.get("/api/reallocation/my");
    expect(notes.body).toHaveLength(1);
    expect(notes.body[0].suggestedHall.name).toBe("A-102");

    const accepted = await coord1.patch(`/api/reallocation/accept/${sent.body.request._id}`);
    expect(accepted.status).toBe(200);
    const final = await Booking.find({}).populate("resource").lean();
    const byTitle = Object.fromEntries(final.map(b => [b.eventTitle, b]));
    expect(byTitle["Coding Workshop"]).toMatchObject({ status: "approved" });
    expect(byTitle["Coding Workshop"].resource.name).toBe("A-102");
    expect(byTitle.AI).toMatchObject({ status: "approved" });
    expect(byTitle.AI.resource.name).toBe("A-101");
    expect(final).toHaveLength(2); // nothing lost or duplicated

    const month = date.slice(0, 7);
    const kumar = await coord1.get("/api/bookings/faculty/test.kumar@example.edu").query({ month });
    const ravi = await coord1.get("/api/bookings/faculty/test.ravi@example.edu").query({ month });
    expect(kumar.body).toMatchObject({ approvedCredits: 1, priorityScore: 100 });
    expect(ravi.body).toMatchObject({ approvedCredits: 1, priorityScore: 100 }); // override approvals are charged too
  });

  test("declining a suggestion rejects only the displaced booking and releases the hold", async () => {
    const date = h.futureDate(46);
    const { originalId, overrideId } = await overrideScenario(date);
    const sent = await admin.post("/api/reallocation/send").send({ bookingId: originalId, overrideBookingId: overrideId, hallId: String(rooms["A-102"]._id) });
    // While pending, A-102 is held: nobody else can book it for that time.
    const blocked = await coord2.post("/api/bookings").send(h.bookingBody(rooms["A-102"], date, "11:00", "12:00", { facultyEmail: "z@example.edu" }));
    expect(blocked.status).toBe(409);
    expect(blocked.body.overrideAllowed).toBe(false);
    const avail = await coord2.get(`/api/resources/${rooms["A-102"]._id}/availability`).query({ date, startTime: "10:00", endTime: "11:00" });
    expect(avail.body).toMatchObject({ available: false, reason: "held_for_reallocation" });

    const declined = await coord1.patch(`/api/reallocation/reject/${sent.body.request._id}`);
    expect(declined.status).toBe(200);
    expect((await Booking.findById(originalId))).toMatchObject({ status: "rejected", rejectionReason: "Reallocation suggestion declined" });
    expect((await Booking.findById(overrideId)).status).toBe("approved");
    const free = await coord2.post("/api/bookings").send(h.bookingBody(rooms["A-102"], date, "11:00", "12:00", { facultyEmail: "z@example.edu" }));
    expect(free.status).toBe(201);
  });

  test("ranking skips held rooms but not rooms with merely pending requests", async () => {
    const date = h.futureDate(47);
    const { originalId, overrideId } = await overrideScenario(date);
    // A pending request for A-102 does not hide it from the ranking.
    await coord2.post("/api/bookings").send(h.bookingBody(rooms["A-102"], date, "10:00", "12:00", { facultyEmail: "p@example.edu" }));
    // An approved booking in A-103 does.
    const a103 = await coord2.post("/api/bookings").send(h.bookingBody(rooms["A-103"], date, "10:00", "12:00", { facultyEmail: "q@example.edu" }));
    await admin.patch(`/api/bookings/${a103.body.booking._id}/approve`);
    const preview = await admin.patch(`/api/bookings/${overrideId}/approve`);
    expect(preview.body.suggestions.map(s => s.hall.name)).toEqual(["A-102", "A-104"]);
    expect(originalId).toBeTruthy();
  });

  test("stale suggestion target is revalidated: occupied or ineligible rooms are refused", async () => {
    const date = h.futureDate(48);
    const { originalId, overrideId } = await overrideScenario(date);
    const a102 = await coord2.post("/api/bookings").send(h.bookingBody(rooms["A-102"], date, "11:30", "12:30", { facultyEmail: "q@example.edu" }));
    await admin.patch(`/api/bookings/${a102.body.booking._id}/approve`); // A-102 taken after the preview
    const stale = await admin.post("/api/reallocation/send").send({ bookingId: originalId, overrideBookingId: overrideId, hallId: String(rooms["A-102"]._id) });
    expect(stale.status).toBe(409);
    expect(stale.body.message).toMatch(/no longer available/);
    const small = await h.createRoom("A-105", { capacity: 20 });
    const ineligible = await admin.post("/api/reallocation/send").send({ bookingId: originalId, overrideBookingId: overrideId, hallId: String(small._id) });
    expect(ineligible.status).toBe(409);
    const same = await admin.post("/api/reallocation/send").send({ bookingId: originalId, overrideBookingId: overrideId, hallId: String(rooms["A-101"]._id) });
    expect(same.status).toBe(409);
    // Nothing changed by the failed attempts.
    expect((await Booking.findById(originalId)).status).toBe("approved");
    expect((await Booking.findById(overrideId)).status).toBe("pending");
    expect(await ReallocationRequest.countDocuments()).toBe(0);
  });

  test("acceptance revalidates the room (deactivated after the suggestion) and fails safely", async () => {
    const date = h.futureDate(49);
    const { originalId, overrideId } = await overrideScenario(date);
    const sent = await admin.post("/api/reallocation/send").send({ bookingId: originalId, overrideBookingId: overrideId, hallId: String(rooms["A-102"]._id) });
    await Resource.updateOne({ _id: rooms["A-102"]._id }, { isActive: false });
    const accept = await coord1.patch(`/api/reallocation/accept/${sent.body.request._id}`);
    expect(accept.status).toBe(409);
    expect((await Booking.findById(originalId)).status).toBe("reallocation_pending"); // not lost
    expect((await ReallocationRequest.findById(sent.body.request._id)).status).toBe("pending");
    // The coordinator can still decline.
    expect((await coord1.patch(`/api/reallocation/reject/${sent.body.request._id}`)).status).toBe(200);
  });

  test("repeated send / accept / decline are refused without side effects", async () => {
    const date = h.futureDate(50);
    const { originalId, overrideId } = await overrideScenario(date);
    const body = { bookingId: originalId, overrideBookingId: overrideId, hallId: String(rooms["A-102"]._id) };
    const sent = await admin.post("/api/reallocation/send").send(body);
    expect((await admin.post("/api/reallocation/send").send(body)).status).toBe(409);
    expect((await coord1.patch(`/api/reallocation/accept/${sent.body.request._id}`)).status).toBe(200);
    expect((await coord1.patch(`/api/reallocation/accept/${sent.body.request._id}`)).status).toBe(404);
    expect((await coord1.patch(`/api/reallocation/reject/${sent.body.request._id}`)).status).toBe(404);
    expect(await Booking.countDocuments({ status: "approved" })).toBe(2);
    expect((await FacultyProfile.findOne({ email: "test.ravi@example.edu" })).priorityScore).toBe(100);
  });

  test("another coordinator cannot accept or decline someone else's suggestion", async () => {
    const date = h.futureDate(51);
    const { originalId, overrideId } = await overrideScenario(date);
    const sent = await admin.post("/api/reallocation/send").send({ bookingId: originalId, overrideBookingId: overrideId, hallId: String(rooms["A-102"]._id) });
    expect((await coord2.patch(`/api/reallocation/accept/${sent.body.request._id}`)).status).toBe(404);
    expect((await coord2.patch(`/api/reallocation/reject/${sent.body.request._id}`)).status).toBe(404);
    expect((await coord2.get("/api/reallocation/my")).body).toHaveLength(0);
    expect((await Booking.findById(originalId)).status).toBe("reallocation_pending");
  });

  test("override against a booking with no free alternative: preview says so, nothing changes", async () => {
    const date = h.futureDate(52);
    const { overrideId } = await overrideScenario(date);
    for (const n of ["A-102", "A-103", "A-104"]) await Resource.updateOne({ _id: rooms[n]._id }, { isActive: false });
    const preview = await admin.patch(`/api/bookings/${overrideId}/approve`);
    expect(preview.body.type).toBe("reallocation");
    expect(preview.body.suggestions).toEqual([]);
    expect(preview.body.message).toMatch(/no eligible alternative/);
  });

  test("deleting a coordinator with a pending reallocation decision is refused", async () => {
    const date = h.futureDate(53);
    const { originalId, overrideId } = await overrideScenario(date);
    await admin.post("/api/reallocation/send").send({ bookingId: originalId, overrideBookingId: overrideId, hallId: String(rooms["A-102"]._id) });
    const c1 = await h.models.User.findOne({ username: "coordinator1" });
    const res = await admin.delete(`/api/auth/coordinator/${c1._id}`);
    expect(res.status).toBe(409);
  });
});
