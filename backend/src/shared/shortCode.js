// Rules for what a short code may look like. Used by url-service (when creating)
// and redirect-service (to reject junk quickly, before touching any cache or database).

export const CODE_PATTERN = /^[A-Za-z0-9_-]{3,30}$/;

// Paths the gateway uses for other things. A link with these codes could never be opened.
const RESERVED_CODES = new Set(["shorten", "analytics", "healthz", "readyz", "metrics"]);

export const isValidCodeFormat = (code) => CODE_PATTERN.test(code);
export const isReservedCode = (code) => RESERVED_CODES.has(code.toLowerCase());
