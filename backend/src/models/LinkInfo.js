import mongoose from "mongoose";

// Lives in the "analytics" database: analytics' OWN copy of basic link details.
//
// Why a copy? With database-per-service, analytics must not read the links database.
// Instead, url-service announces every new link on a stream ("link created"),
// and the analytics worker saves what it needs here.
const linkInfoSchema = new mongoose.Schema({
  shortCode: { type: String, required: true, unique: true },
  originalUrl: { type: String, required: true },
  createdAt: { type: Date, required: true },
});

export const LinkInfo = mongoose.model("LinkInfo", linkInfoSchema);
