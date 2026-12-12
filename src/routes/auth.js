/**
 * Authentication & User Management Routes
 * 
 * Defines endpoints for login, registration, and administrative user control.
 */

const express = require("express");
const {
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
} = require("../controllers/authController");

const requireAuth = require("../middlewares/requireAuth");
const requireRole = require("../middlewares/requireRole");
const { createLoginLimiter } = require("../middlewares/loginRateLimit");
const router = express.Router();
const loginLimiter = createLoginLimiter();
// Exposed so tests can reset the in-memory counters between cases.
router.loginLimiter = loginLimiter;

/**
 * Public Routes
 */
router.post("/login", loginLimiter, loginUser);

// Anyone may REQUEST admin access; the account starts disabled and needs approval by an active admin.
router.post("/admin/request", (req,res,next) => { req.body = {...req.body, role: "admin"}; return registerUser(req,res,next); });
router.post("/register", requireAuth, requireRole("admin"), (req,res,next) => { req.body = {...req.body, role: "coordinator"}; return registerUser(req,res,next); });

/**
 * Protected Routes (Logged-in users only)
 */
router.post("/logout", requireAuth, logoutUser);
router.get("/me", requireAuth, getMe);

/**
 * Admin-Only Routes
 * 
 * These require both a valid session and the 'admin' role.
 */

// Coordinator Management
router.get("/coordinators", requireAuth, requireRole("admin"), getCoordinators);
router.delete("/coordinator/:id", requireAuth, requireRole("admin"), deleteCoordinator);

// Admin Account Management
router.get("/admin/active", requireAuth, requireRole("admin"), getActiveAdmins);
router.get("/admin/pending", requireAuth, requireRole("admin"), getPendingAdmins);
router.patch("/admin/:id/approve", requireAuth, requireRole("admin"), approveAdmin);
router.delete("/admin/:id/reject", requireAuth, requireRole("admin"), rejectAdmin);
router.patch("/admin/:id/disable", requireAuth, requireRole("admin"), disableAdmin);
router.delete("/admin/:id/remove", requireAuth, requireRole("admin"), removeAdmin);

module.exports = router;


