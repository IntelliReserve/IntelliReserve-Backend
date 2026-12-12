/**
 * GET /api/admin/stats — live dashboard figures computed from the database.
 * (Replaces previously hard-coded demo numbers.)
 */
const express = require("express");
const User = require("../models/user");
const Resource = require("../models/resource");
const Booking = require("../models/booking");
const FacultyProfile = require("../models/facultyProfile");
const { sendError } = require("../utils/validation");

const router = express.Router();

router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const [coordinators, activeAdmins, pendingAdminRequests, activeResources, facultyProfiles, pendingBookings, upcomingApproved, awaitingReallocation] = await Promise.all([
      User.countDocuments({ role: "coordinator" }),
      User.countDocuments({ role: "admin", status: "active" }),
      User.countDocuments({ role: "admin", status: "disabled" }),
      Resource.countDocuments({ isActive: true }),
      FacultyProfile.countDocuments(),
      Booking.countDocuments({ status: "pending" }),
      Booking.countDocuments({ status: "approved", endTime: { $gt: now } }),
      Booking.countDocuments({ status: "reallocation_pending" })
    ]);
    res.json({ coordinators, activeAdmins, pendingAdminRequests, activeResources, facultyProfiles, pendingBookings, upcomingApproved, awaitingReallocation, generatedAt: now });
  } catch (err) {
    sendError(res, err, "Stats Error");
  }
});

module.exports = router;
