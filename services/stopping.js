// The server is stopping (lib/shutdown.js, PLAN #156). Work that is no job run
// (those get their schedule's signal, #127), such as the emails and photo
// removals sent after answering (services/afterAnswering.js), hears it here
// and stops between items, or cuts off a call that may be asked again.
let controller = new AbortController();

// The signal: aborted once the server begins to stop.
export const stopping = () => controller.signal;

// Given first thing by the shutdown (server.js runServer).
export const beginStopping = () => controller.abort();

// For tests: a server that goes on after a test of stopping.
export const resetStoppingForTests = () => {
  controller = new AbortController();
};
