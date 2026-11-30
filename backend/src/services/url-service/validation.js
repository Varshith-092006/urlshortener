// Small, pure functions: no database, no network. Easy to unit-test.
import { isReservedCode, isValidCodeFormat } from "../../shared/shortCode.js";

// Returns an error message, or null when the URL is fine.
export function checkOriginalUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return "originalUrl is required";
  if (value.length > 2048) return "URL is too long (max 2048 characters)";

  let url;
  try {
    url = new URL(value); // the browser-standard URL parser
  } catch {
    return "Invalid URL format";
  }
  // Blocks javascript:, data:, file: ... links that could be used for attacks.
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Only http and https links are allowed";
  return null;
}

// Returns an error message, or null when the custom code is fine (or not given).
export function checkCustomCode(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !isValidCodeFormat(value)) {
    return "Custom code must be 3-30 characters: letters, numbers, - or _";
  }
  if (isReservedCode(value)) return "That code is reserved";
  return null;
}
