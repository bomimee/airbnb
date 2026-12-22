// Work the server finishes before it stops (lib/shutdown.js, PLAN #122): the
// handlers that move money, and the work done after answering a request
// (services/afterAnswering.js). A guest who closes the tab during a capture
// ends the connection, not the handler, so a shutdown that waited only for
// connections could close the database under a capture or refund still
// running. It waits for these instead.
const running = new Set();

// Watches a promise until it settles. A rejection is left as it was (this
// adds no handler that would hide it).
export const trackUntilSettled = (promise) => {
  const tracked = Promise.resolve(promise).finally(() => running.delete(tracked));
  running.add(tracked);
  return promise;
};

// Wraps an async route handler so a shutdown waits for it.
export const finishBeforeExit =
  (handler) =>
  (req, res, next) =>
    trackUntilSettled(handler(req, res, next));

// Settles once nothing tracked is running, including work started by the
// work it waited for (a handler that answers and then queues emails).
export const allFinished = async () => {
  while (running.size) await Promise.allSettled([...running]);
};
