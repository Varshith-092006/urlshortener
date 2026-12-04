import axios from "axios";

// Locally, every request goes to the Nginx gateway, which routes it to the right service:
//   POST /shorten       -> url-service
//   GET  /analytics/... -> analytics-api
//
// On Render there is no gateway: each service has its own URL, so analytics can
// point somewhere else with VITE_ANALYTICS_URL. If it isn't set, both use the same URL.
const backendUrl = import.meta.env.VITE_BACKEND_URL || "http://localhost:8080";

const api = axios.create({ baseURL: backendUrl });

export const analyticsApi = axios.create({
  baseURL: import.meta.env.VITE_ANALYTICS_URL || backendUrl,
});

export default api;
