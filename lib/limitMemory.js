// What this server remembers about the request limits per address (PLAN P6-1,
// #98), so a flood from one address is turned away before the database. The
// limits themselves are counted in the database (db.js takeRateLimitSlot): it
// takes a lock and a few queries per request, more than many of the requests
// it guards. Two things are kept here, per limit and address:
//   - a refusal the database gave: for at most `maxRefusalSeconds` (so a slot
//     given back meanwhile, as a sign-in that works gives back its own, is
//     seen again soon) requests are refused without asking the database
//     again, told to wait until the time the database named.
//   - how many requests are waiting for the database now. Past `maxWaiting`,
//     more are told the server is busy instead of each holding a database
//     connection while it waits for the same lock.
// Each server instance keeps its own memory; the database count is still what
// lets a request through.
export const createLimitMemory = ({ now = Date.now, maxRefusalSeconds = 60, maxWaiting = 4, maxAddresses = 10_000 } = {}) => {
  const refusedUntil = new Map(); // key → { until, retryAt }: when the memory stops answering, when the database said to come back
  const waiting = new Map(); // key → requests asking the database now

  // A full memory first drops the refusals that ended, then the oldest ones,
  // so many addresses at once cannot make it grow without end.
  const makeRoom = () => {
    if (refusedUntil.size < maxAddresses) return;
    const time = now();
    for (const [key, { until }] of refusedUntil) if (until <= time) refusedUntil.delete(key);
    for (const key of refusedUntil.keys()) {
      if (refusedUntil.size < maxAddresses) break;
      refusedUntil.delete(key);
    }
  };

  return {
    // While a refusal of `key` is remembered: the seconds until the database
    // said to come back (for Retry-After). 0 when none is remembered.
    refusedFor: (key) => {
      const refusal = refusedUntil.get(key);
      if (refusal === undefined) return 0;
      const time = now();
      if (refusal.until <= time) {
        refusedUntil.delete(key);
        return 0;
      }
      return Math.max(1, Math.ceil((refusal.retryAt - time) / 1000));
    },
    // The database refused `key` for `retryAfterSeconds`.
    rememberRefusal: (key, retryAfterSeconds) => {
      const seconds = Math.max(1, Number(retryAfterSeconds) || 1);
      const time = now();
      refusedUntil.delete(key);
      makeRoom();
      refusedUntil.set(key, { until: time + Math.min(seconds, maxRefusalSeconds) * 1000, retryAt: time + seconds * 1000 });
    },
    // One more request of `key` asks the database: false (and nothing
    // counted) when `maxWaiting` already are. Call `leave` once it has its answer.
    enter: (key) => {
      const count = waiting.get(key) ?? 0;
      if (count >= maxWaiting) return false;
      waiting.set(key, count + 1);
      return true;
    },
    leave: (key) => {
      const count = (waiting.get(key) ?? 0) - 1;
      if (count > 0) waiting.set(key, count);
      else waiting.delete(key);
    },
    // For tests: how many keys are held.
    size: () => ({ refused: refusedUntil.size, waiting: waiting.size }),
  };
};
