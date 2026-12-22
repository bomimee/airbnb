// Structured log lines (PLAN P6-3): one JSON object per line, which Render's
// log search can filter by field. server.js writes one per request in
// production, and one for every server error.
//
// A request line names the route's pattern (/api/bookings/:id), never the
// address that was asked for: an address can carry a secret (a calendar export
// token in the path, a link token in the query). Nothing about the guest
// either: no IP address, account or email. Every answer gets an X-Request-Id
// header, and the error line for that request carries the same id, so a
// guest's report ("it failed, id ...") can be found in the log.
import { randomUUID } from "node:crypto";
import process from "node:process";

export const jsonLine = (level, event, fields = {}) =>
  JSON.stringify({ time: new Date().toISOString(), level, event, ...fields });

const levelFor = (status) => (status >= 500 ? "error" : status >= 400 ? "warn" : "info");

// write(line): where request lines go; null writes none (the id header is
// still set). skip({ route, status }): true for requests not worth a line.
export const requestLog =
  ({ write = null, skip = () => false } = {}) =>
  (req, res, next) => {
    const started = process.hrtime.bigint();
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    if (write) {
      res.on("finish", () => {
        // Routers are mounted at the root, so the route's own path is the
        // whole pattern; null when no route answered (a 404, a refused body).
        const route = typeof req.route?.path === "string" ? req.route.path : null;
        const status = res.statusCode;
        if (skip({ route, status })) return;
        const ms = Number((process.hrtime.bigint() - started) / 1_000_000n);
        write(jsonLine(levelFor(status), "request", { requestId, method: req.method, route, status, ms }));
      });
    }
    next();
  };
