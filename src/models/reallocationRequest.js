/**
 * Reallocation Request Model
 * 
 * Stores system-generated suggestions for coordinators when a booking 
 * has been displaced by an administrator-approved override.
 */

const mongoose = require("mongoose");

const reallocationRequestSchema = new mongoose.Schema(
  {
    // Link to the original booking that was displaced
    displacedBooking: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Booking",
      required: true
    },

    // The coordinator who needs to make the decision
    coordinator: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true
    },

    // The alternative resource suggested by the Reallocation Engine
    suggestedHall: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Resource",
      required: true
    },

    // Copy of the displaced booking's interval. While the request is pending the
    // suggested hall is HELD for this interval: no other approval may take it.
    startTime: { type: Date, default: null },
    endTime: { type: Date, default: null },

    // Admin who sent the suggestion
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    // State of the suggestion
    status: {
      type: String,
      enum: ["pending", "accepted", "rejected"],
      default: "pending"
    }
  },
  { timestamps: true }
);

reallocationRequestSchema.index({ suggestedHall: 1, status: 1, startTime: 1 });
reallocationRequestSchema.index({ coordinator: 1, status: 1 });
// At most one pending suggestion per displaced booking
reallocationRequestSchema.index({ displacedBooking: 1 }, { unique: true, partialFilterExpression: { status: "pending" } });

module.exports = mongoose.model(
  "ReallocationRequest",
  reallocationRequestSchema
);
