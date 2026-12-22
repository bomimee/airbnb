// Asking for a password in a terminal without showing it (PLAN P5-3,
// scripts/create-host.mjs). The question is written once, by this code; then
// everything readline would draw (the typed characters, and the whole line it
// redraws after a backspace or Ctrl-L) is dropped until Enter.
import process from "node:process";
import readline from "node:readline";
import { Writable } from "node:stream";

// Resolves with the line typed after `question`. Ctrl-C calls onInterrupt
// (the script exits). `input` must be a terminal (isTTY) for the typing to be
// hidden: readline then reads it key by key and echoes nothing itself.
export const askHidden = (question, { input = process.stdin, output = process.stdout, onInterrupt } = {}) =>
  new Promise((resolve, reject) => {
    let muted = false;
    const quiet = new Writable({
      write(chunk, encoding, done) {
        if (!muted) output.write(chunk, encoding);
        done();
      },
    });
    const rl = readline.createInterface({ input, output: quiet, terminal: true });
    rl.on("SIGINT", () => {
      muted = false;
      output.write("\n");
      rl.close();
      if (onInterrupt) onInterrupt();
      reject(new Error("interrupted"));
    });
    output.write(question);
    muted = true;
    rl.question("", (answer) => {
      muted = false;
      output.write("\n");
      rl.close();
      resolve(answer);
    });
  });
