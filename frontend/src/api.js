import axios from "axios";

// Every request goes to the Nginx gateway, which routes it to the right service:
//   POST /shorten       -> url-service
//   GET  /analytics/... -> analytics-api
const api = axios.create({
  baseURL: import.meta.env.VITE_BACKEND_URL || "http://localhost:8080",
});

export default api;
