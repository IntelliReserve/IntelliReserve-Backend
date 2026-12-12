/**
 * Faculty Profile Model
 * 
 * Tracks credit usage and fairness metrics for individual faculty members.
 * Profiles are automatically created upon the first booking request by a faculty.
 */

const mongoose = require("mongoose");

const facultyProfileSchema = new mongoose.Schema(
    {
        // Unique identifier linked to their institutional email
        email: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            lowercase: true
        },
        name: {
            type: String,
            required: true,
            trim: true
        },
        department: {
            type: String,
            trim: true
        },
        // Maximum allowed credits per month (default: 20)
        monthlyQuota: {
            type: Number,
            default: 20
        },
        // Dynamic score from 0-100 indicating booking priority.
        // Decreases when monthly quota is exceeded.
        priorityScore: {
            type: Number,
            default: 100,
            min: 0
        },
        // Concurrency token: every approval for this faculty increments it inside
        // the approval transaction, so concurrent approvals are serialized and
        // credit totals/penalties are computed from up-to-date data.
        accountingVersion: {
            type: Number,
            default: 0
        }
    },
    {
        timestamps: true
    }
);

module.exports = mongoose.model("FacultyProfile", facultyProfileSchema);

