/**
 * Override and reallocation workflow.
 *
 * sendSuggestion (admin), one transaction:
 *   - the original booking must still be approved and overlap the override request;
 *   - locks the original room and the suggested hall;
 *   - re-validates the hall (active, same type, capacity >= original room, free);
 *   - original booking -> reallocation_pending (keeps its old room id until accepted);
 *   - override request  -> approved (with credit accounting);
 *   - creates a pending ReallocationRequest that HOLDS the hall for that interval.
 * decide (displaced coordinator only), one transaction:
 *   - accept: re-validates the hall (ignoring its own hold), moves the booking, approved;
 *   - decline: booking -> rejected ("Reallocation suggestion declined"), hold released.
 * Repeating any step fails with 404/409 because each step requires the
 * previous state; nothing is applied twice.
 */
const ReallocationRequest = require('../models/reallocationRequest');
const Booking = require('../models/booking');
const { runTransaction, lockResources, findOccupancy, applyApprovalAccounting } = require('../services/occupancy');
const { HttpError, sendError, requireObjectId } = require('../utils/validation');

function assertEligibleHall(hall, origin) {
  if (!hall || !origin || !hall.isActive || hall.type !== origin.type || hall.capacity < origin.capacity || String(hall._id) === String(origin._id)) {
    throw new HttpError(409, 'Alternative room is ineligible');
  }
}

const sendSuggestion = async (req, res) => {
  try {
    const bookingId = requireObjectId(req.body?.bookingId, 'booking ID');
    const overrideBookingId = requireObjectId(req.body?.overrideBookingId, 'override ID');
    const hallId = requireObjectId(req.body?.hallId, 'hall ID');
    const request = await runTransaction(async session => {
      const booking = await Booking.findOne({ _id: bookingId, status: 'approved' }).session(session);
      const override = await Booking.findOne({ _id: overrideBookingId, overriddenBooking: bookingId, status: 'pending', isConflict: true }).session(session);
      if (!booking || !override || String(booking.resource) !== String(override.resource) || booking.startTime >= override.endTime || booking.endTime <= override.startTime) {
        throw new HttpError(409, 'Override is no longer valid');
      }
      const rooms = await lockResources([booking.resource, hallId], session);
      const origin = rooms.get(String(booking.resource));
      const hall = rooms.get(String(hallId));
      if (!origin || !origin.isActive) throw new HttpError(409, 'Original room is no longer active');
      const overrideOcc = await findOccupancy(override.resource, override.startTime, override.endTime, { excludeBookingIds: [booking._id, override._id] }, session);
      if (overrideOcc.approved) throw new HttpError(409, 'Other approved conflicts must be resolved first');
      if (overrideOcc.hold) throw new HttpError(409, 'The requested room is held for another pending reallocation');
      assertEligibleHall(hall, origin);
      const hallOcc = await findOccupancy(hall._id, booking.startTime, booking.endTime, { excludeBookingIds: [booking._id] }, session);
      if (hallOcc.approved || hallOcc.hold) throw new HttpError(409, 'Alternative room is no longer available');

      booking.status = 'reallocation_pending';
      await booking.save({ session });
      const accounting = await applyApprovalAccounting(override, origin, session);
      override.status = 'approved';
      override.rejectionReason = '';
      override.priorityScoreAtBooking = accounting.priorityScore;
      override.creditsCharged = accounting.creditsCharged;
      override.decidedBy = req.session.user.userId;
      override.decidedAt = new Date();
      await override.save({ session });
      const [created] = await ReallocationRequest.create([{
        displacedBooking: booking._id,
        coordinator: booking.coordinator,
        suggestedHall: hall._id,
        startTime: booking.startTime,
        endTime: booking.endTime,
        sentBy: req.session.user.userId
      }], { session });
      return created;
    });
    res.status(201).json({ success: true, message: 'Override approved. Suggestion sent to the displaced coordinator.', request });
  } catch (e) {
    sendError(res, e, 'Send Suggestion Error');
  }
};

async function decide(req, res, accept) {
  try {
    const id = requireObjectId(req.params.id, 'suggestion ID');
    const userId = req.session.user.userId;
    const booking = await runTransaction(async session => {
      const request = await ReallocationRequest.findOne({ _id: id, coordinator: userId, status: 'pending' }).session(session);
      if (!request) throw new HttpError(404, 'Pending suggestion not found');
      const booking = await Booking.findOne({ _id: request.displacedBooking, coordinator: userId, status: 'reallocation_pending' }).session(session);
      if (!booking) throw new HttpError(409, 'Booking is no longer awaiting reallocation');
      if (accept) {
        const rooms = await lockResources([request.suggestedHall, booking.resource], session);
        assertEligibleHall(rooms.get(String(request.suggestedHall)), rooms.get(String(booking.resource)));
        const occ = await findOccupancy(request.suggestedHall, booking.startTime, booking.endTime, { excludeBookingIds: [booking._id], excludeRequestIds: [request._id] }, session);
        if (occ.approved || occ.hold) throw new HttpError(409, 'Alternative room is no longer available');
        booking.resource = request.suggestedHall;
        booking.status = 'approved';
        booking.rejectionReason = '';
      } else {
        booking.status = 'rejected';
        booking.rejectionReason = 'Reallocation suggestion declined';
      }
      booking.decidedAt = new Date();
      request.status = accept ? 'accepted' : 'rejected';
      await booking.save({ session });
      await request.save({ session });
      return booking;
    });
    res.json({ success: true, message: accept ? 'Hall allocated successfully' : 'Suggestion rejected', booking });
  } catch (e) {
    sendError(res, e, 'Reallocation Decision Error');
  }
}

const acceptSuggestion = (req, res) => decide(req, res, true);
const rejectSuggestion = (req, res) => decide(req, res, false);

const getMyReallocationRequests = async (req, res) => {
  try {
    const requests = await ReallocationRequest.find({ coordinator: req.session.user.userId, status: 'pending' })
      .populate({ path: 'displacedBooking', populate: { path: 'resource' } })
      .populate('suggestedHall')
      .sort({ createdAt: -1 })
      .lean();
    res.json(requests);
  } catch (e) {
    sendError(res, e, 'Get Reallocation Requests Error');
  }
};

module.exports = { sendSuggestion, acceptSuggestion, rejectSuggestion, getMyReallocationRequests };
