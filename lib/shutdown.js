// Stopping the server without cutting off work in progress (PLAN #122).
// Render sends SIGTERM when a new deploy is live (every merge to main) and on
// restarts, and kills the process if it is still running 30 seconds later.
// Ending at once would cut off a capture waiting for PayPal or a refund being
// sent: the money stays right (the result arrives by webhook, and resends are
// idempotent), but a guest who has just paid sees an error page.
//
// makeShutdown returns the handler server.js gives SIGTERM and SIGINT. In order:
//   0. give the stop signal (services/stopping.js, #156): the work done after
//      answering stops between items;
//   1. stop the job and calendar-sync timers, so no new run starts;
//   2. stop taking connections and wait for the open ones to end
//      (connections left open between requests are closed as they go idle);
//   3. wait for the work still running: the money handlers and the work done
//      after answering (services/inFlight.js; a handler whose client has gone
//      is still running), and the job runs in progress;
//   4. close the database pool and exit with 0.
// If that takes longer than the deadline, it exits with 1, saying what was
// still running; whatever was cut off is then picked up as described above.
import process from "node:process";

export const SHUTDOWN_DEADLINE_MS = 25_000;

export const makeShutdown = ({
  server,
  beginStopping = () => {},
  stopSchedules = async () => {},
  afterRequests = async () => {},
  closePool = async () => {},
  deadlineMs = SHUTDOWN_DEADLINE_MS,
  idleSweepMs = 500,
  log = (line) => console.log(line),
  exit = (code) => process.exit(code),
}) => {
  let shuttingDown = null;
  return (signal) => {
    shuttingDown ??= (async () => {
      log(`[shutdown] ${signal}: taking no new requests, finishing the ones in progress`);
      const waitingFor = new Set(["requests", "background work"]);
      // A wait that fails is logged and counts as over: it must not end the
      // process before the rest is done.
      const settle = (step, work) =>
        Promise.resolve()
          .then(work)
          .catch((error) => log(`[shutdown] ${step} failed: ${error.message}`));

      try {
        beginStopping();
      } catch (error) {
        log(`[shutdown] giving the stop signal failed: ${error.message}`);
      }

      const schedulesStopped = settle("stopping the schedules", stopSchedules);
      const closed = new Promise((resolve) => server.close(() => resolve()));
      // close() ends the connections idle right now; these end the ones that
      // go idle once their request is answered.
      const idleSweep = setInterval(() => server.closeIdleConnections?.(), idleSweepMs);

      const finished = (async () => {
        await closed;
        waitingFor.delete("requests");
        await Promise.all([schedulesStopped, settle("waiting for work in progress", afterRequests)]);
        waitingFor.delete("background work");
        waitingFor.add("database pool");
        await settle("closing the database pool", closePool);
        waitingFor.delete("database pool");
        return "finished";
      })();
      let deadline;
      const timedOut = new Promise((resolve) => {
        deadline = setTimeout(() => resolve("timed out"), deadlineMs);
      });

      const outcome = await Promise.race([finished, timedOut]);
      clearTimeout(deadline);
      clearInterval(idleSweep);
      if (outcome === "timed out") {
        log(`[shutdown] still running after ${deadlineMs / 1000}s: ${[...waitingFor].join(", ")}; exiting anyway`);
        server.closeAllConnections?.();
        exit(1);
        return;
      }
      log("[shutdown] done");
      exit(0);
    })();
    return shuttingDown;
  };
};
