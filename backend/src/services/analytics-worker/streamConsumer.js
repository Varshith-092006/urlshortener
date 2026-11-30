import { consumerGroup, streams } from "../../shared/keys.js";
import { logger } from "../../shared/logger.js";
import { eventsProcessed } from "../../shared/metrics.js";

// Reads a Redis Stream as part of a CONSUMER GROUP, in batches, reliably.
//
//   XREADGROUP  "give me up to N messages nobody in my group has taken yet"
//   handleBatch  do the work (write to MongoDB...)
//   XACK         "done, you can forget these"  <- only AFTER the work succeeded
//
// If this worker crashes between XREADGROUP and XACK, the messages stay "pending".
// rescueStuckMessages() (run every 30 s by every worker) takes over messages that have been
// pending for over a minute, so nothing is lost. This is "at-least-once" delivery.
//
// Options:
//   redis        a DEDICATED connection (XREADGROUP with BLOCK holds the connection while it waits)
//   stream       which stream to read
//   consumerName unique per worker copy, e.g. "worker-<hostname>"
//   parse        message -> clean object, or null if the message is broken
//   handleBatch  async (cleanObjects[]) => {}  does the real work
export function createStreamConsumer({ redis, stream, consumerName, batchSize, parse, handleBatch }) {
  let running = false;
  let loopDone = Promise.resolve();

  async function createGroupIfMissing() {
    try {
      // "0" = start from the very first message; MKSTREAM = create the stream if it doesn't exist
      await redis.xGroupCreate(stream, consumerGroup, "0", { MKSTREAM: true });
      logger.info({ stream, group: consumerGroup }, "created consumer group");
    } catch (err) {
      if (!String(err.message).includes("BUSYGROUP")) throw err; // BUSYGROUP = already exists, fine
    }
  }

  // Turns raw messages into clean objects. Broken ones ("poison messages") go to the
  // dead-letter stream so they can be inspected, instead of failing the batch forever.
  async function splitValidAndBroken(messages) {
    const valid = [];
    for (const { id, message } of messages) {
      const parsed = parse(message);
      if (parsed) {
        valid.push(parsed);
      } else {
        logger.warn({ stream, id, message }, "broken message moved to dead-letter stream");
        await redis.xAdd(streams.deadLetters, "*", { stream, id, data: JSON.stringify(message) });
        eventsProcessed.inc({ stream, result: "dead_letter" });
      }
    }
    return valid;
  }

  async function processMessages(messages) {
    const valid = await splitValidAndBroken(messages);
    if (valid.length > 0) await handleBatch(valid);
    await redis.xAck(stream, consumerGroup, messages.map((m) => m.id));
    eventsProcessed.inc({ stream, result: "ok" }, valid.length);
  }

  async function loop() {
    while (running) {
      try {
        const response = await redis.xReadGroup(
          consumerGroup,
          consumerName,
          { key: stream, id: ">" }, // ">" = only messages never delivered to anyone in the group
          { COUNT: batchSize, BLOCK: 2000 }, // wait up to 2 s for new messages
        );
        if (!response) continue; // nothing new

        await processMessages(response[0].messages);
      } catch (err) {
        // e.g. MongoDB is down. We did NOT ack, so the messages stay pending and
        // rescueStuckMessages() retries them later. Pause briefly so we don't spin.
        logger.error({ err: err.message, stream }, "batch failed, will retry");
        eventsProcessed.inc({ stream, result: "error" });
        await sleep(1000);
      }
    }
  }

  async function rescueStuckMessages() {
    try {
      // Claim messages that some worker took over 60 s ago but never acknowledged
      // (that worker probably crashed, or the batch failed).
      const { messages } = await redis.xAutoClaim(stream, consumerGroup, consumerName, 60_000, "0-0", {
        COUNT: batchSize,
      });
      const stillThere = messages.filter(Boolean); // deleted messages come back as null
      if (stillThere.length === 0) return;

      logger.info({ stream, count: stillThere.length }, "rescuing stuck messages");
      await processMessages(stillThere);
    } catch (err) {
      logger.error({ err: err.message, stream }, "rescue failed, will try again later");
    }
  }

  return {
    async start() {
      await createGroupIfMissing();
      running = true;
      loopDone = loop();
      logger.info({ stream, consumer: consumerName }, "consuming stream");
    },
    rescueStuckMessages,
    async stop() {
      running = false;
      await loopDone; // let the current batch finish (graceful shutdown)
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
