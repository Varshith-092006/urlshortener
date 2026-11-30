import Sqids from "sqids";
import { keys } from "../../shared/keys.js";

// Makes short codes that never clash, without asking the database "is this taken?".
//
// 1) A shared counter in Redis. Each url-service copy reserves a BLOCK of numbers at once:
//      copy A: INCRBY 1000 -> 1000  => owns 1..1000
//      copy B: INCRBY 1000 -> 2000  => owns 1001..2000
//    INCRBY is atomic, so two copies can never get the same block.
// 2) The number is turned into a short, non-guessable code with Sqids
//    (base62-style letters + numbers, shuffled so 1, 2, 3 don't look like 1, 2, 3).

const sqids = new Sqids({ minLength: 6 }); // 1 -> e.g. "Uk3Ld7"

export function createIdGenerator(redis, blockSize) {
  let next = 0; // next number to hand out
  let last = 0; // last number in our current block

  // Two requests can arrive while we are fetching a new block; they share this promise.
  let refill = null;

  async function reserveBlock() {
    const end = await redis.incrBy(keys.idCounter, blockSize);
    next = end - blockSize + 1;
    last = end;
  }

  async function nextNumber() {
    while (next === 0 || next > last) {
      refill ??= reserveBlock().finally(() => (refill = null));
      await refill;
    }
    return next++;
  }

  return {
    async nextCode() {
      return sqids.encode([await nextNumber()]);
    },
  };
}
