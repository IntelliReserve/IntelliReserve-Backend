const Booking = require('../models/booking');
const Resource = require('../models/resource');
const { rankRooms } = require('./ranking');
const { occupiedResourceIds } = require('./occupancy');

/**
 * Rank alternative rooms for a displaced booking (read-only preview).
 * A room is excluded when it is occupied — an approved booking or a pending
 * reallocation hold overlaps the displaced booking's interval. Pending booking
 * requests do not exclude a room. The chosen room is re-validated inside the
 * transaction that sends the suggestion, so a stale preview fails safely (409).
 */
async function findAlternativeHalls(displacedBooking) {
  if (!displacedBooking?.resource) return [];
  const now = new Date(), lastWeek = new Date(now.getTime() - 7 * 86400000);
  const [resources, occupied, utilization] = await Promise.all([
    Resource.find({ isActive: true, type: displacedBooking.resource.type }).lean(),
    occupiedResourceIds(displacedBooking.startTime, displacedBooking.endTime),
    Booking.aggregate([{ $match: { status: 'approved', startTime: { $gte: lastWeek, $lte: now } } }, { $group: { _id: '$resource', count: { $sum: 1 } } }])
  ]);
  return rankRooms(displacedBooking.resource, resources, occupied, new Map(utilization.map(x => [String(x._id), x.count])));
}

module.exports = { findAlternativeHalls };
