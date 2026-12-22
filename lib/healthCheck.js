// Whether the database answers (PLAN P6-3): GET /api/health/db, for a person
// or an uptime monitor checking the site. Render's own check, every few
// seconds, is GET /api/health, which does not touch the database: asking it
// that often would keep the Neon compute from ever sleeping (the jobs run every
// 15 minutes so that it can). A new version still never gets traffic without
// its database: the server checks it, and the migrations, before it listens.
//
// The endpoint is public, so the database is asked at most once every
// `cacheMs`: requests in between share the last answer, and requests that
// arrive while a question is out wait for it. A database that does not answer
// within `timeoutMs` counts as down (Render waits 5 seconds for an answer).
//
// ping: async () => resolves when the database answers (db.js pingDatabase).
// onChange({ ok, problem }): called when the answer first comes back down, and
// when it changes after that; for the log.
// `now` is a monotonic clock: a system clock set back must not keep an old
// answer for that long.
export const makeHealthCheck = ({
  ping,
  cacheMs = 5000,
  timeoutMs = 3000,
  now = () => performance.now(),
  onChange = () => {},
}) => {
  let last = null; // { ok, at }
  let inFlight = null;

  const ask = async () => {
    let timer;
    try {
      await Promise.race([
        ping(),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
      return { ok: true };
    } catch (error) {
      return { ok: false, problem: error?.message || String(error) };
    } finally {
      clearTimeout(timer);
    }
  };

  return async () => {
    if (last && now() - last.at < cacheMs) return last.ok;
    if (!inFlight) {
      inFlight = ask().then((result) => {
        const changed = last ? last.ok !== result.ok : !result.ok;
        // State first: a throwing onChange must not leave a rejected promise
        // that every later request would get.
        last = { ok: result.ok, at: now() };
        inFlight = null;
        if (changed) {
          try {
            onChange(result);
          } catch {
            /* a log line that failed changes nothing */
          }
        }
        return result.ok;
      });
    }
    return inFlight;
  };
};
