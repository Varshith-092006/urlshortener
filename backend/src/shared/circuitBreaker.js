// CIRCUIT BREAKER: stop calling something that keeps failing, so users get a quick
// answer instead of all waiting for timeouts. Works like the fuse box in a house.
//
//   CLOSED    -> normal. Calls go through. Count failures in a row.
//   OPEN      -> too many failures. Reject calls immediately for `resetAfterMs`.
//   HALF_OPEN -> the wait is over. Let ONE call try. Success -> CLOSED, failure -> OPEN again.

export class CircuitOpenError extends Error {
  constructor(name) {
    super(`circuit "${name}" is open`);
    this.name = "CircuitOpenError";
  }
}

export class CircuitBreaker {
  constructor({ name, failureThreshold = 5, resetAfterMs = 30_000, timeoutMs = 1000, onStateChange = () => {} }) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.resetAfterMs = resetAfterMs;
    this.timeoutMs = timeoutMs;
    this.onStateChange = onStateChange;

    this.state = "CLOSED";
    this.failures = 0;
    this.openedAt = 0;
  }

  async call(fn) {
    if (this.state === "OPEN") {
      if (Date.now() - this.openedAt < this.resetAfterMs) throw new CircuitOpenError(this.name);
      this.#setState("HALF_OPEN"); // waited long enough: allow one test call
    }

    try {
      const result = await withTimeout(fn(), this.timeoutMs);
      this.failures = 0;
      if (this.state !== "CLOSED") this.#setState("CLOSED");
      return result;
    } catch (err) {
      this.failures += 1;
      if (this.state === "HALF_OPEN" || this.failures >= this.failureThreshold) {
        this.openedAt = Date.now();
        this.#setState("OPEN");
      }
      throw err;
    }
  }

  #setState(state) {
    this.state = state;
    this.onStateChange(state);
  }
}

// Rejects if `promise` takes longer than `ms`.
export function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
