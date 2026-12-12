/**
 * Named lock documents used to serialize transactions that must not run
 * concurrently but do not otherwise write a common document (e.g. two admins
 * removing each other). A transaction "takes" the lock by incrementing it;
 * a concurrent transaction doing the same gets a write conflict and is retried.
 */
const mongoose = require("mongoose");

const lockSchema = new mongoose.Schema(
  { _id: { type: String }, version: { type: Number, default: 0 } },
  { versionKey: false }
);

module.exports = mongoose.model("Lock", lockSchema);
