/**
 * Booking Management Controller
 *
 * 1. Coordinators create booking requests (status `pending`). Requests never
 *    occupy a room; only approvals and reallocation holds do (see services/occupancy.js).
 * 2. Admins approve or reject pending requests. Approval runs in a transaction
 *    that locks the room, re-checks occupancy, charges faculty credits and
 *    applies the priority penalty exactly once.
 * 3. An override request (conflicting with an approved booking) is approved via
 *    the reallocation workflow (controllers/reallocationController.js).
 *
 * Status lifecycle:
 *   pending ──approve──▶ approved ──(override)──▶ reallocation_pending ──accept──▶ approved (new room)
 *      │                                                     └──decline──▶ rejected
 *      └──reject──▶ rejected
 */
const Booking = require("../models/booking");
const Resource = require("../models/resource");
const FacultyProfile = require("../models/facultyProfile");
const { findAlternativeHalls } = require("../services/reallocationEngine");
const { runTransaction, lockResources, findOccupancy, applyApprovalAccounting, creditTotals, DEFAULT_QUOTA } = require("../services/occupancy");
const { fetchDemandForDate } = require("../services/forecastClient");
const { HttpError, sendError, requireObjectId, str, email: parseEmail, optionalInt } = require("../utils/validation");
const { parseInterval, monthWindow, parseMonth } = require("../utils/time");

const monthKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;

/**
 * POST /api/bookings — create a booking request (coordinator).
 * 409 {conflict:true, overrideAllowed:true} when an approved booking overlaps and
 * no override was requested; 409 {overrideAllowed:false} when the room is held
 * for a pending reallocation decision.
 */
const createBooking = async (req, res) => {
  try {
    const body = req.body || {};
    const facultyEmail = parseEmail(body.facultyEmail);
    const facultyName = str(body.facultyName, { label: "Faculty name", max: 100, required: true });
    const facultyDepartment = str(body.facultyDepartment, { label: "Department", max: 100 });
    const facultyDesignation = str(body.facultyDesignation, { label: "Designation", max: 100 });
    const eventTitle = str(body.eventTitle, { label: "Event title", max: 150, required: true });
    const eventDescription = str(body.eventDescription, { label: "Event description", max: 1000 });
    const resourceId = requireObjectId(body.resourceId, "resourceId");
    const { start, end } = parseInterval(body.date, body.startTime, body.endTime);
    // `capacity` is the field name the existing form sends for expected attendees.
    const expectedAttendees = optionalInt(body.expectedAttendees ?? body.capacity, { label: "Expected attendees", min: 1, max: 10000 });
    const overrideRequested = body.overrideRequested === true;

    if (start < new Date()) throw new HttpError(400, "Cannot create booking for a past time slot");

    const resource = await Resource.findById(resourceId).lean();
    if (!resource || !resource.isActive) return res.status(404).json({ message: "Resource not found or inactive" });
    if (expectedAttendees && Number.isFinite(resource.capacity) && expectedAttendees > resource.capacity) {
      throw new HttpError(400, `Expected attendees (${expectedAttendees}) exceed ${resource.name}'s capacity (${resource.capacity})`);
    }

    const { approved: conflictBooking, hold } = await findOccupancy(resourceId, start, end);
    if (!conflictBooking && hold) {
      throw new HttpError(409, "This room is temporarily held for a reallocation awaiting another coordinator's decision. Choose another room or time.", { conflict: true, overrideAllowed: false });
    }
    let conflictReason = "";
    if (conflictBooking) {
      if (!overrideRequested) {
        return res.status(409).json({ success: false, conflict: true, overrideAllowed: true, message: "Resource already booked. Do you want to request override?" });
      }
      conflictReason = str(body.conflictReason, { label: "Override reason", max: 500 });
      if (!conflictReason) throw new HttpError(400, "Override reason required");
    }

    const profile = await FacultyProfile.findOneAndUpdate(
      { email: facultyEmail },
      { $setOnInsert: { email: facultyEmail, name: facultyName, department: facultyDepartment } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );

    const booking = await Booking.create({
      coordinator: req.session.user.userId,
      resource: resourceId,
      facultyName, facultyDepartment, facultyDesignation, facultyEmail,
      eventTitle, eventDescription,
      expectedAttendees,
      startTime: start,
      endTime: end,
      status: "pending",
      priorityScoreAtBooking: profile.priorityScore,
      isConflict: Boolean(conflictBooking),
      conflictReason,
      overriddenBooking: conflictBooking ? conflictBooking._id : null
    });

    const payload = {
      success: true,
      status: booking.status,
      message: conflictBooking
        ? "Override request submitted. An administrator will review it."
        : "Booking request submitted and is pending admin approval",
      booking
    };
    // Advisory only: an experimental, campus-wide forecast never blocks or alters a booking.
    const demand = await fetchDemandForDate(body.date);
    if (demand?.demand_level === "HIGH") {
      payload.demandNotice = {
        level: "HIGH",
        predictedBookings: demand.predicted_bookings,
        message: "Experimental forecast (trained on synthetic data): campus-wide booking demand on this date is predicted to be high. This does not affect approval."
      };
    }
    return res.status(201).json(payload);
  } catch (error) {
    return sendError(res, error, "Create Booking Error");
  }
};

/** GET /api/bookings/my — the coordinator's own bookings, newest first. */
const getMyBookings = async (req, res) => {
  try {
    const bookings = await Booking.find({ coordinator: req.session.user.userId })
      .populate("resource", "name type block capacity creditCost")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    return res.status(200).json(bookings);
  } catch (error) {
    return sendError(res, error, "Get My Bookings Error");
  }
};

/**
 * GET /api/bookings/availability?from=YYYY-MM-DD&days=N — approved bookings in a
 * bounded window (default: next 14 days, max 62) for calendar-style views.
 */
const getAvailability = async (req, res) => {
  try {
    const days = optionalInt(req.query.days, { label: "days", min: 1, max: 62 }) || 14;
    let from = new Date(); from.setHours(0, 0, 0, 0);
    if (req.query.from !== undefined) from = parseInterval(req.query.from, "00:00", "00:01").start;
    const to = new Date(from); to.setDate(to.getDate() + days);
    const bookings = await Booking.find({ status: "approved", startTime: { $lt: to }, endTime: { $gt: from } })
      .populate("resource", "name type block capacity")
      .select("resource startTime endTime status eventTitle")
      .sort({ startTime: 1 })
      .lean();
    return res.status(200).json(bookings);
  } catch (error) {
    return sendError(res, error, "Get Availability Error");
  }
};

/** GET /api/bookings/pending — admin review queue. */
const getPendingBookings = async (req, res) => {
  try {
    const bookings = await Booking.find({ status: "pending" })
      .populate("coordinator", "username role")
      .populate("resource")
      .populate({ path: "overriddenBooking", select: "eventTitle facultyName startTime endTime status" })
      .sort({ createdAt: -1 })
      .lean();
    return res.status(200).json(bookings);
  } catch (error) {
    return sendError(res, error, "Get Pending Error");
  }
};

/** GET /api/bookings — admin history (most recent 1000). */
const getAllBookings = async (req, res) => {
  try {
    const bookings = await Booking.find()
      .populate("coordinator", "username role")
      .populate("resource")
      .sort({ createdAt: -1 })
      .limit(1000)
      .lean();
    return res.status(200).json(bookings);
  } catch (error) {
    return sendError(res, error, "Get All Bookings Error");
  }
};

/**
 * PATCH /api/bookings/:id/approve (admin)
 *
 * Override requests whose original booking still occupies the slot return a
 * reallocation preview (ranked alternatives) and change nothing; the admin then
 * calls POST /api/reallocation/send. Everything else is approved atomically.
 */
const approveBooking = async (req, res) => {
  try {
    const id = requireObjectId(req.params.id, "booking id");
    const existing = await Booking.findById(id).lean();
    if (!existing) throw new HttpError(404, "Booking not found");
    if (existing.status !== "pending") throw new HttpError(409, `Booking is already ${existing.status.replace("_", " ")}`);

    if (existing.isConflict && existing.overriddenBooking) {
      const displacedBooking = await Booking.findOne({
        _id: existing.overriddenBooking,
        status: "approved",
        resource: existing.resource,
        startTime: { $lt: existing.endTime },
        endTime: { $gt: existing.startTime }
      }).populate("resource");
      if (displacedBooking) {
        const suggestions = await findAlternativeHalls(displacedBooking);
        return res.status(200).json({
          success: true,
          type: "reallocation",
          message: suggestions.length
            ? "This request overrides an approved booking. Choose an alternative room for the displaced booking."
            : "This request overrides an approved booking, but no eligible alternative room is free for that time. Reject the request or ask the coordinator to change the time.",
          suggestions,
          displacedBooking,
          bookingToApprove: existing._id
        });
      }
      // The original booking no longer occupies the slot: approve as a normal request.
    }

    const result = await runTransaction(async session => {
      const booking = await Booking.findOne({ _id: id, status: "pending" }).session(session);
      if (!booking) throw new HttpError(409, "Booking was already processed");
      const rooms = await lockResources([booking.resource], session);
      const room = rooms.get(String(booking.resource));
      if (!room || !room.isActive) throw new HttpError(409, "Resource not found or inactive");
      const { approved, hold } = await findOccupancy(booking.resource, booking.startTime, booking.endTime, { excludeBookingIds: [booking._id] }, session);
      if (approved) throw new HttpError(409, `Resource is no longer available: "${approved.eventTitle}" is already approved for an overlapping time`);
      if (hold) throw new HttpError(409, "Resource is held for a pending reallocation decision at this time");
      const accounting = await applyApprovalAccounting(booking, room, session);
      booking.status = "approved";
      booking.rejectionReason = "";
      booking.priorityScoreAtBooking = accounting.priorityScore;
      booking.creditsCharged = accounting.creditsCharged;
      booking.decidedBy = req.session.user.userId;
      booking.decidedAt = new Date();
      await booking.save({ session });
      return { booking, accounting };
    });

    return res.status(200).json({
      success: true,
      status: result.booking.status,
      message: result.accounting.penalty
        ? `Booking approved. Faculty exceeded the monthly quota; priority score reduced by ${result.accounting.penalty} to ${result.accounting.priorityScore}.`
        : "Booking approved successfully",
      booking: result.booking,
      accounting: result.accounting
    });
  } catch (error) {
    return sendError(res, error, "Approve Booking Error");
  }
};

/** PATCH /api/bookings/:id/reject (admin) — only pending requests; atomic. */
const rejectBooking = async (req, res) => {
  try {
    const id = requireObjectId(req.params.id, "booking id");
    const reason = str(req.body?.reason, { label: "Reason", max: 500 });
    const booking = await Booking.findOneAndUpdate(
      { _id: id, status: "pending" },
      { status: "rejected", rejectionReason: reason, decidedBy: req.session.user.userId, decidedAt: new Date() },
      { returnDocument: "after" }
    );
    if (!booking) {
      const exists = await Booking.exists({ _id: id });
      throw new HttpError(exists ? 409 : 404, exists ? "Only pending bookings can be rejected" : "Booking not found");
    }
    return res.status(200).json({ success: true, status: booking.status, message: "Booking rejected", booking });
  } catch (error) {
    return sendError(res, error, "Reject Booking Error");
  }
};

/**
 * GET /api/bookings/faculty/:email?month=YYYY-MM
 * Credits for the calendar month (campus time) of `month`, default the current month.
 *   approvedCredits — sum of credits charged by approved bookings in that month
 *   pendingCredits  — credits that pending requests would charge if approved
 *   usedCredits     — same as approvedCredits (kept for API compatibility)
 */
const getFacultyProfile = async (req, res) => {
  try {
    const email = parseEmail(req.params.email);
    const window = parseMonth(req.query.month) || monthWindow(new Date());
    const month = monthKey(window.start);
    const profile = await FacultyProfile.findOne({ email }).lean();
    const { approved, pending } = profile ? await creditTotals(email, window) : { approved: 0, pending: 0 };
    return res.status(200).json({
      email,
      name: profile?.name || "",
      department: profile?.department || "",
      monthlyQuota: profile?.monthlyQuota ?? DEFAULT_QUOTA,
      priorityScore: profile?.priorityScore ?? 100,
      exists: Boolean(profile),
      month,
      usedCredits: approved,
      approvedCredits: approved,
      pendingCredits: pending
    });
  } catch (error) {
    return sendError(res, error, "Get Faculty Profile Error");
  }
};

/** GET /api/bookings/fairness-stats — recently active and lowest-priority faculty. */
const getFairnessStats = async (req, res) => {
  try {
    const select = "email name department monthlyQuota priorityScore updatedAt";
    const [topFaculty, lowPriority] = await Promise.all([
      FacultyProfile.find().select(select).sort({ updatedAt: -1 }).limit(5).lean(),
      FacultyProfile.find().select(select).sort({ priorityScore: 1, updatedAt: -1 }).limit(5).lean()
    ]);
    return res.status(200).json({ lowPriority, topFaculty, msg: "System fairness statistics retrieved" });
  } catch (error) {
    return sendError(res, error, "Get Fairness Stats Error");
  }
};

module.exports = {
  createBooking,
  getMyBookings,
  getAvailability,
  getPendingBookings,
  getAllBookings,
  approveBooking,
  rejectBooking,
  getFacultyProfile,
  getFairnessStats
};
