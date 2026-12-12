/**
 * Authentication and User Management Controller
 *
 * - Public admin "registration" only files an ACCESS REQUEST: the account is
 *   created disabled and cannot sign in until an active admin approves it.
 * - Coordinators are created by admins.
 * - An admin can never remove or disable their own account, and the last
 *   active admin can never be removed or disabled (serialized with a lock so two
 *   admins removing each other concurrently cannot leave zero admins).
 */
const bcrypt = require("bcrypt");
const User = require("../models/user");
const Booking = require("../models/booking");
const Lock = require("../models/lock");
const { runTransaction } = require("../services/occupancy");
const { HttpError, sendError, requireObjectId, newUsername, newPassword } = require("../utils/validation");

const BCRYPT_ROUNDS = 12;
// Compared against when the username does not exist, so unknown and known
// usernames take similar time (reduces username enumeration by timing).
const DUMMY_HASH = bcrypt.hashSync("intellireserve-timing-equalizer", BCRYPT_ROUNDS);
const ADMIN_LOCK = "admin-membership";

const publicUser = user => ({ id: user._id, username: user.username, role: user.role, status: user.status });

/** Shared by POST /admin/request (public, role forced to admin) and POST /register (admin creates coordinator). */
const registerUser = async (req, res) => {
  try {
    const { role } = req.body || {};
    if (!["admin", "coordinator"].includes(role)) throw new HttpError(400, "Username, password and role are required");
    const username = newUsername(req.body.username);
    const password = newPassword(req.body.password);
    if (await User.exists({ username })) throw new HttpError(400, "User already exists");
    const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);
    let user;
    try {
      user = await User.create({ username, password: hashedPassword, role, status: role === "admin" ? "disabled" : "active" });
    } catch (err) {
      if (err?.code === 11000) throw new HttpError(400, "User already exists");
      throw err;
    }
    return res.status(201).json({
      message: role === "admin"
        ? "Admin access request submitted. An existing administrator must approve it before you can sign in."
        : "Coordinator account created",
      user: publicUser(user)
    });
  } catch (err) {
    return sendError(res, err, "Registration Error");
  }
};

/** POST /api/auth/login */
const loginUser = async (req, res) => {
  try {
    const { username, password, role } = req.body || {};
    if (!username || !password || !role) throw new HttpError(400, "Username, password and role are required");
    if (typeof username !== "string" || typeof password !== "string" || !["admin", "coordinator"].includes(role) || username.length > 100 || Buffer.byteLength(password) > 72) {
      throw new HttpError(400, "Invalid credentials format");
    }
    const user = await User.findOne({ username: username.trim() });
    // Always run bcrypt so response time does not reveal whether the username exists.
    const passwordOk = await bcrypt.compare(password, user ? user.password : DUMMY_HASH);
    if (!user || !passwordOk || user.role !== role) {
      req.loginLimiter?.fail();
      return res.status(401).json({ message: "Invalid credentials" });
    }
    // Only a caller who knows the password learns the account is not yet active.
    if (user.status !== "active") {
      return res.status(403).json({ message: user.role === "admin" ? "This admin account is awaiting approval or has been disabled" : "User account is disabled" });
    }
    req.loginLimiter?.succeed();
    await new Promise((resolve, reject) => req.session.regenerate(err => (err ? reject(err) : resolve())));
    req.session.user = { userId: user._id, role: user.role, status: user.status, username: user.username };
    return res.status(200).json({
      success: true,
      message: "Login successful",
      user: { userId: String(user._id), username: user.username, role: user.role, status: user.status }
    });
  } catch (err) {
    return sendError(res, err, "Login Error");
  }
};

/** POST /api/auth/logout */
const logoutUser = (req, res, next) => {
  req.session.destroy(err => {
    if (err) return next(err);
    res.clearCookie("ir.sid", { path: "/", httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
    return res.status(200).json({ message: "User successfully logged out" });
  });
};

/** GET /api/auth/me — requireAuth has already reloaded the user from the database. */
const getMe = (req, res) => {
  const u = req.session.user;
  return res.status(200).json({ success: true, user: { userId: String(u.userId), role: u.role, status: u.status, username: u.username } });
};

const getPendingAdmins = async (req, res) => {
  try {
    res.status(200).json(await User.find({ role: "admin", status: "disabled" }).select("-password").sort({ createdAt: 1 }).lean());
  } catch (err) {
    sendError(res, err, "Pending Admins Error");
  }
};

/** PATCH /api/auth/admin/:id/approve */
const approveAdmin = async (req, res) => {
  try {
    const id = requireObjectId(req.params.id, "admin id");
    const admin = await User.findOneAndUpdate({ _id: id, role: "admin", status: "disabled" }, { status: "active" }, { returnDocument: "after" });
    if (!admin) throw new HttpError(404, "Pending admin request not found");
    return res.status(200).json({ message: "Admin approved successfully" });
  } catch (err) {
    return sendError(res, err, "Approve Admin Error");
  }
};

/** DELETE /api/auth/admin/:id/reject — deletes a pending (disabled) admin request. */
const rejectAdmin = async (req, res) => {
  try {
    const id = requireObjectId(req.params.id, "admin id");
    const deleted = await User.findOneAndDelete({ _id: id, role: "admin", status: "disabled" });
    if (!deleted) throw new HttpError(404, "Pending admin request not found");
    return res.status(200).json({ message: "Admin request rejected" });
  } catch (err) {
    return sendError(res, err, "Reject Admin Error");
  }
};

async function ensureLock(id) {
  try { await Lock.updateOne({ _id: id }, { $setOnInsert: { version: 0 } }, { upsert: true }); }
  catch (err) { if (err?.code !== 11000) throw err; }
}

/**
 * Disable or delete another admin. Runs in a transaction that bumps a shared
 * lock document, then refuses if no OTHER active admin would remain.
 */
async function changeAdmin(req, mode) {
  const id = requireObjectId(req.params.id, "admin id");
  if (String(req.session.user.userId) === id) {
    throw new HttpError(400, mode === "remove" ? "Admin cannot remove themselves" : "Admin cannot disable themselves");
  }
  await ensureLock(ADMIN_LOCK);
  return runTransaction(async session => {
    await Lock.updateOne({ _id: ADMIN_LOCK }, { $inc: { version: 1 } }, { session });
    const target = await User.findOne({ _id: id, role: "admin" }).session(session);
    if (!target) throw new HttpError(404, "Admin not found");
    if (target.status === "active") {
      const remaining = await User.countDocuments({ role: "admin", status: "active", _id: { $ne: target._id } }).session(session);
      if (remaining < 1) throw new HttpError(409, "Cannot remove or disable the last active administrator");
    }
    if (mode === "remove") await User.deleteOne({ _id: target._id }).session(session);
    else await User.updateOne({ _id: target._id }, { status: "disabled" }).session(session);
    return target;
  });
}

/** PATCH /api/auth/admin/:id/disable */
const disableAdmin = async (req, res) => {
  try {
    await changeAdmin(req, "disable");
    return res.status(200).json({ message: "Admin disabled successfully" });
  } catch (err) {
    return sendError(res, err, "Disable Admin Error");
  }
};

/** DELETE /api/auth/admin/:id/remove */
const removeAdmin = async (req, res) => {
  try {
    await changeAdmin(req, "remove");
    return res.status(200).json({ message: "Admin removed permanently" });
  } catch (err) {
    return sendError(res, err, "Remove Admin Error");
  }
};

const getCoordinators = async (req, res) => {
  try {
    res.status(200).json(await User.find({ role: "coordinator" }).select("-password").sort({ username: 1 }).lean());
  } catch (err) {
    sendError(res, err, "Coordinators Error");
  }
};

/**
 * DELETE /api/auth/coordinator/:id
 * Refused while the coordinator has a booking awaiting their reallocation
 * decision (deleting them would leave the booking undecidable). Their other
 * bookings are kept as history.
 */
const deleteCoordinator = async (req, res) => {
  try {
    const id = requireObjectId(req.params.id, "coordinator id");
    if (await Booking.exists({ coordinator: id, status: "reallocation_pending" })) {
      throw new HttpError(409, "This coordinator has a booking awaiting their reallocation decision. Resolve it before deleting the account.");
    }
    const coordinator = await User.findOneAndDelete({ _id: id, role: "coordinator" });
    if (!coordinator) throw new HttpError(404, "Coordinator not found");
    return res.status(200).json({ message: "Coordinator deleted successfully" });
  } catch (err) {
    return sendError(res, err, "Delete Coordinator Error");
  }
};

const getActiveAdmins = async (req, res) => {
  try {
    res.status(200).json(await User.find({ role: "admin", status: "active" }).select("-password").sort({ username: 1 }).lean());
  } catch (err) {
    sendError(res, err, "Active Admins Error");
  }
};

module.exports = {
  registerUser,
  loginUser,
  logoutUser,
  getMe,
  getPendingAdmins,
  approveAdmin,
  rejectAdmin,
  disableAdmin,
  removeAdmin,
  getCoordinators,
  deleteCoordinator,
  getActiveAdmins
};
