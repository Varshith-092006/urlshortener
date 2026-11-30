import mongoose from "mongoose";

// Lives in the "links" database. Owned by url-service (writes) and redirect-service (reads).
const urlSchema = new mongoose.Schema({
  // unique: true makes MongoDB refuse a second document with the same code.
  // That is our protection against two requests saving the same code at once.
  shortCode: { type: String, required: true, unique: true },
  originalUrl: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
});

export const Url = mongoose.model("Url", urlSchema);
