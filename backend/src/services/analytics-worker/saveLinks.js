import { LinkInfo } from "../../models/LinkInfo.js";

// Handles a batch of "link created" events: keep analytics' own copy of each link's details.
// $setOnInsert only writes when the document is new, so handling the same event twice is harmless.
export async function saveLinks(links) {
  await LinkInfo.bulkWrite(
    links.map(({ shortCode, originalUrl, createdAt }) => ({
      updateOne: {
        filter: { shortCode },
        update: { $setOnInsert: { originalUrl, createdAt } },
        upsert: true,
      },
    })),
    { ordered: false },
  );
}
