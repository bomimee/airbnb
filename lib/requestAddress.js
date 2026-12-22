// How the server saw a request's address (PLAN P6-3, 2/4): for the host's
// TRUST_PROXY check (GET /api/host/request-address, src/utils/proxyCheck.js).
// Shown only to the host, about the host's own request.
//   address         Express's req.ip under TRUST_PROXY
//   forwardedFor    the X-Forwarded-For entries, left to right
//   connectionFrom  the address the connection came from (the nearest proxy)
//   trustProxy      the TRUST_PROXY setting as written
import process from "node:process";

export const requestAddressReport = (req, env = process.env) => ({
  address: req.ip ?? null,
  forwardedFor: String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean),
  connectionFrom: req.socket?.remoteAddress ?? null,
  trustProxy: String(env.TRUST_PROXY ?? "").trim(),
});
