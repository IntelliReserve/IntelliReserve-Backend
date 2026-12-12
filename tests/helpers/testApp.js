/**
 * Integration-test harness: the REAL Express app (routes, middleware, session
 * store) against a REAL MongoDB replica set, in a DEDICATED database.
 *
 * Safety: refuses to run unless the database name ends with "_test", so the
 * development database (`intellireserve`) can never be wiped by tests.
 * Override with MONGO_TEST_URI (CI uses a disposable container).
 */
// Campus timezone for every Date computed by the app and the tests.
process.env.TZ = process.env.CAMPUS_TIMEZONE || "Asia/Kolkata";
process.env.NODE_ENV = "test";
// Optional services point at ports nothing listens on unless a test overrides them.
process.env.FORECAST_URL = process.env.TEST_FORECAST_URL || "http://127.0.0.1:59998";
process.env.CHAT_URL = process.env.TEST_CHAT_URL || "http://127.0.0.1:59999";

const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const request = require("supertest");
const { createApp } = require("../../src/app");
const User = require("../../src/models/user");
const Resource = require("../../src/models/resource");
const Booking = require("../../src/models/booking");
const FacultyProfile = require("../../src/models/facultyProfile");
const ReallocationRequest = require("../../src/models/reallocationRequest");
const Lock = require("../../src/models/lock");
const authRouter = require("../../src/routes/auth");

const TEST_URI = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017/intellireserve_test?replicaSet=rs0&directConnection=true";
const ORIGIN = "http://localhost:5173";
const PASSWORD = "correct-horse-battery-staple";
const models = [User, Resource, Booking, FacultyProfile, ReallocationRequest, Lock];

async function setup({ origins = [ORIGIN] } = {}) {
  await mongoose.connect(TEST_URI);
  const name = mongoose.connection.name;
  if (!name || !name.endsWith("_test")) {
    await mongoose.disconnect();
    throw new Error(`Refusing to run integration tests against database "${name}" (name must end with _test)`);
  }
  await mongoose.connection.dropDatabase();
  for (const m of models) await m.createCollection().catch(() => {}); // collections must exist before use in transactions
  for (const m of models) await m.syncIndexes();
  const app = createApp({ sessionSecret: "test-session-secret-that-is-long-enough-123", origins });
  return app;
}

async function teardown() {
  if (mongoose.connection.readyState === 1 && mongoose.connection.name.endsWith("_test")) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
}

async function reset() {
  for (const m of models) await m.deleteMany({});
  await mongoose.connection.collection("sessions").deleteMany({}).catch(() => {});
  authRouter.loginLimiter.reset();
}

async function createUser(username, role = "coordinator", status = "active") {
  // Low bcrypt cost keeps the suite fast; production code uses 12 rounds.
  return User.create({ username, role, status, password: await bcrypt.hash(PASSWORD, 4) });
}

/** A supertest agent that keeps cookies and sends the anti-CSRF header. */
function agent(app) {
  return request.agent(app).set("X-Requested-With", "XMLHttpRequest");
}

async function loginAs(app, username, role) {
  const a = agent(app);
  const res = await a.post("/api/auth/login").send({ username, password: PASSWORD, role });
  if (res.status !== 200) throw new Error(`login failed for ${username}: ${res.status} ${JSON.stringify(res.body)}`);
  return a;
}

let roomCounter = 0;
async function createRoom(name, extra = {}) {
  roomCounter += 1;
  const m = /^([A-D])-(\d)(\d{2})/.exec(name);
  return Resource.create({
    name, type: "classroom", capacity: 60, block: "Academic Block 1",
    wing: m ? m[1] : null, floor: m ? Number(m[2]) : null, creditCost: 1, isActive: true, ...extra
  });
}

/** YYYY-MM-DD for a date `days` from today in campus time (always in the future). */
function futureDate(days = 30) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function bookingBody(room, date, startTime, endTime, extra = {}) {
  return {
    facultyName: "Dr. Test Kumar", facultyDepartment: "CSE", facultyDesignation: "Professor",
    facultyEmail: "test.kumar@example.edu", eventTitle: "Coding Workshop", eventDescription: "",
    resourceId: String(room._id), date, startTime, endTime, capacity: 30, ...extra
  };
}

/** Minimal stand-in for Jest's test.each on top of node:test. */
const { test: nodeTest } = require("node:test");
const each = rows => (title, fn) => rows.forEach(row => nodeTest(title.replace(/%[sid]/g, (() => { let i = 0; return () => String(row[i++]); })()), () => fn(...row)));

module.exports = { each, setup, teardown, reset, createUser, agent, loginAs, createRoom, futureDate, bookingBody, ORIGIN, PASSWORD, models: { User, Resource, Booking, FacultyProfile, ReallocationRequest, Lock } };
