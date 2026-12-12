/**
 * Room occupancy, concurrency control and faculty credit accounting.
 *
 * WHAT OCCUPIES A ROOM
 *   - an `approved` booking for that room, and
 *   - a HOLD: a `pending` ReallocationRequest suggesting that room, for the
 *     displaced booking's interval (the displaced coordinator has not decided yet).
 *   `pending` booking requests do NOT occupy a room: several coordinators may
 *   request the same slot; the admin approves one and the rest then fail the
 *   approval check.
 *
 * CONCURRENCY STRATEGY (per-room serialization inside MongoDB transactions)
 *   Every operation that can make a room occupied (approve, override approval,
 *   sending a suggestion, accepting a suggestion) runs in a multi-document
 *   transaction and FIRST increments `lockVersion` on every Resource document it
 *   will occupy or check. Two transactions touching the same room therefore
 *   write the same document; MongoDB aborts one with a WriteConflict
 *   (TransientTransactionError) and `withTransaction` retries it. The retry runs
 *   on a fresh snapshot, sees the winner's committed booking, and fails the
 *   overlap check with HTTP 409. Without the lock, snapshot isolation would
 *   allow "write skew": both transactions check, both insert different
 *   documents, both commit.
 *   Approvals also increment the faculty profile's `accountingVersion`, which
 *   serializes concurrent approvals for one faculty member so the monthly
 *   credit total and the priority penalty are computed from committed data.
 */
const mongoose = require("mongoose");
const Booking = require("../models/booking");
const Resource = require("../models/resource");
const ReallocationRequest = require("../models/reallocationRequest");
const FacultyProfile = require("../models/facultyProfile");
const { monthWindow } = require("../utils/time");

const DEFAULT_QUOTA = 20;

/** Run `work(session)` in a transaction with automatic retry on transient conflicts. */
async function runTransaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await work(session); });
    return result;
  } finally {
    await session.endSession();
  }
}

/**
 * Take the per-room locks (sorted to keep a stable order) and return the rooms,
 * read inside the transaction. Missing rooms map to null.
 */
async function lockResources(ids, session) {
  const unique = [...new Set(ids.map(String))].sort();
  const rooms = new Map();
  for (const id of unique) {
    const room = await Resource.findOneAndUpdate(
      { _id: id },
      { $inc: { lockVersion: 1 } },
      { session, returnDocument: "after", timestamps: false }
    ).lean();
    rooms.set(id, room);
  }
  return rooms;
}

/**
 * Find what occupies `resourceId` during [start, end).
 * @returns {Promise<{approved: object|null, hold: object|null}>}
 */
async function findOccupancy(resourceId, start, end, { excludeBookingIds = [], excludeRequestIds = [] } = {}, session = null) {
  const approved = await Booking.findOne({
    resource: resourceId,
    status: "approved",
    startTime: { $lt: end },
    endTime: { $gt: start },
    _id: { $nin: excludeBookingIds }
  }).session(session).lean();
  let hold = await ReallocationRequest.findOne({
    suggestedHall: resourceId,
    status: "pending",
    startTime: { $lt: end },
    endTime: { $gt: start },
    _id: { $nin: excludeRequestIds }
  }).session(session).lean();
  if (!hold) {
    // Requests created before start/end were stored on them: derive the interval.
    const legacy = await ReallocationRequest.find({ suggestedHall: resourceId, status: "pending", startTime: null, _id: { $nin: excludeRequestIds } })
      .populate({ path: "displacedBooking", select: "startTime endTime status" }).session(session).lean();
    hold = legacy.find(r => r.displacedBooking && r.displacedBooking.startTime < end && r.displacedBooking.endTime > start) || null;
  }
  return { approved, hold };
}

/** Resource ids occupied (approved or held) at any point of [start, end). Used for ranking. */
async function occupiedResourceIds(start, end) {
  const [bookings, holds] = await Promise.all([
    Booking.find({ status: "approved", startTime: { $lt: end }, endTime: { $gt: start } }).select("resource").lean(),
    ReallocationRequest.find({ status: "pending", startTime: { $lt: end }, endTime: { $gt: start } }).select("suggestedHall").lean()
  ]);
  return new Set([...bookings.map(b => String(b.resource)), ...holds.map(h => String(h.suggestedHall))]);
}

/**
 * Original penalty rule, unchanged: if approving pushes the month's approved
 * credits above the quota, deduct 10 + 5 per full 5 credits of excess.
 */
function computePenalty(usedBefore, cost, quota) {
  const total = usedBefore + cost;
  if (total <= quota) return { total, excess: 0, penalty: 0 };
  const excess = total - quota;
  return { total, excess, penalty: 10 + Math.floor(excess / 5) * 5 };
}

const bookingCredits = b => (Number.isFinite(b.creditsCharged) ? b.creditsCharged : (b.resource?.creditCost ?? 1));

/** Approved and pending credits for a faculty member in the calendar month window. */
async function creditTotals(facultyEmail, window, { excludeBookingId = null, session = null } = {}) {
  const filter = { facultyEmail, status: { $in: ["approved", "pending"] }, startTime: { $gte: window.start, $lt: window.end } };
  if (excludeBookingId) filter._id = { $ne: excludeBookingId };
  const bookings = await Booking.find(filter).select("status creditsCharged resource").populate({ path: "resource", select: "creditCost" }).session(session).lean();
  let approved = 0, pending = 0;
  for (const b of bookings) {
    if (b.status === "approved") approved += bookingCredits(b);
    else pending += b.resource?.creditCost ?? 1;
  }
  return { approved, pending };
}

/**
 * Charge credits for a booking that is becoming approved (call inside the
 * approval transaction, before saving the booking). Returns the values to
 * store on the booking.
 */
async function applyApprovalAccounting(booking, resource, session) {
  const cost = resource?.creditCost ?? 1;
  if (!booking.facultyEmail) return { creditsCharged: cost, priorityScore: booking.priorityScoreAtBooking ?? 100, penalty: 0 };
  const profile = await FacultyProfile.findOneAndUpdate(
    { email: booking.facultyEmail },
    { $inc: { accountingVersion: 1 }, $setOnInsert: { name: booking.facultyName || booking.facultyEmail, department: booking.facultyDepartment || "" } },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, session }
  );
  const window = monthWindow(booking.startTime);
  const { approved: usedBefore } = await creditTotals(booking.facultyEmail, window, { excludeBookingId: booking._id, session });
  const quota = Number.isFinite(profile.monthlyQuota) ? profile.monthlyQuota : DEFAULT_QUOTA;
  const { penalty, excess, total } = computePenalty(usedBefore, cost, quota);
  let priorityScore = profile.priorityScore;
  if (penalty > 0) {
    priorityScore = Math.max(0, profile.priorityScore - penalty);
    await FacultyProfile.updateOne({ _id: profile._id }, { $set: { priorityScore } }, { session });
  }
  return { creditsCharged: cost, priorityScore, penalty, excess, usedAfter: total, quota };
}

module.exports = {
  runTransaction,
  lockResources,
  findOccupancy,
  occupiedResourceIds,
  computePenalty,
  creditTotals,
  applyApprovalAccounting,
  DEFAULT_QUOTA
};
