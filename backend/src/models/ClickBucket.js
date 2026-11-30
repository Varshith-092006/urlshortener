import mongoose from "mongoose";

// Lives in the "analytics" database. ONE document per link per hour:
//   { shortCode: "aB3xYz", hour: 2026-11-30T14:00Z, clicks: 312 }
// This "time bucket" design lets us answer "clicks today / this week / per hour"
// and keeps writes small: the worker adds to a number instead of inserting a row per click.
const clickBucketSchema = new mongoose.Schema({
  shortCode: { type: String, required: true },
  hour: { type: Date, required: true },
  clicks: { type: Number, default: 0 },
});

clickBucketSchema.index({ shortCode: 1, hour: 1 }, { unique: true });

export const ClickBucket = mongoose.model("ClickBucket", clickBucketSchema);
