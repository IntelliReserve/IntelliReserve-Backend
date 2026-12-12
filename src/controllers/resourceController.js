/**
 * Resource Controller — inventory listing and availability.
 * Availability uses the same occupancy definition as approvals
 * (approved bookings + pending reallocation holds; see services/occupancy.js).
 */
const Resource = require("../models/resource");
const { findOccupancy, occupiedResourceIds } = require("../services/occupancy");
const { requireObjectId, str, sendError } = require("../utils/validation");
const { parseInterval } = require("../utils/time");

const TYPES = new Set(["hall", "classroom"]);

function resourceFilter(query) {
  const filter = { isActive: true };
  const type = str(query.type, { label: "type", max: 20 });
  const block = str(query.block, { label: "block", max: 100 });
  if (type) {
    if (!TYPES.has(type)) return null;
    filter.type = type;
  }
  if (block) filter.block = block;
  return filter;
}

/** GET /api/resources?type=&block= — active resources sorted by name. */
const getResources = async (req, res) => {
  try {
    const filter = resourceFilter(req.query);
    if (!filter) return res.status(200).json([]);
    const resources = await Resource.find(filter).sort({ name: 1 }).lean();
    return res.status(200).json(resources);
  } catch (error) {
    return sendError(res, error, "Get Resources Error");
  }
};

/** GET /api/resources/:id/availability?date=&startTime=&endTime= */
const checkResourceAvailability = async (req, res) => {
  try {
    const id = requireObjectId(req.params.id, "resource id");
    const { start, end } = parseInterval(req.query.date, req.query.startTime, req.query.endTime);
    const { approved, hold } = await findOccupancy(id, start, end);
    if (approved) return res.status(200).json({ available: false, reason: "booked", conflictBookingId: approved._id });
    if (hold) return res.status(200).json({ available: false, reason: "held_for_reallocation" });
    return res.status(200).json({ available: true });
  } catch (error) {
    return sendError(res, error, "Check Availability Error");
  }
};

/** GET /api/resources/availability/bulk?date=&startTime=&endTime=&block=&type= */
const getBulkAvailability = async (req, res) => {
  try {
    const { start, end } = parseInterval(req.query.date, req.query.startTime, req.query.endTime);
    const filter = resourceFilter(req.query);
    if (!filter) return res.status(200).json([]);
    const [resources, occupied] = await Promise.all([
      Resource.find(filter).sort({ name: 1 }).lean(),
      occupiedResourceIds(start, end)
    ]);
    return res.status(200).json(resources.map(resource => ({ ...resource, available: !occupied.has(String(resource._id)) })));
  } catch (error) {
    return sendError(res, error, "Bulk Availability Error");
  }
};

module.exports = { getResources, checkResourceAvailability, getBulkAvailability };
