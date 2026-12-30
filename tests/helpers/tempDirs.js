// Test files' temporary folders (PLAN #191). Each has the id of the process
// that made it in its name, sentilow-<kind>-<process id>-XXXXXX, so that a
// folder left by a run that was cut off can be told from one in use.
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const newDir = (kind) => mkdtempSync(path.join(os.tmpdir(), `sentilow-${kind}-${process.pid}-`));

// The database's folder. startTestEnv removes it: it has to stop PostgreSQL first.
export const databaseDir = () => newDir("pg");

// A folder of migration files, removed when the test file's process ends,
// also when a test failed.
const dirsUntilExit = [];
export const migrationFilesDir = () => {
  if (dirsUntilExit.length === 0) {
    process.once("exit", () => {
      for (const dir of dirsUntilExit) rmSync(dir, { recursive: true, force: true });
    });
  }
  const dir = newDir("mig");
  dirsUntilExit.push(dir);
  return dir;
};

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

// PostgreSQL can outlive the test file that started it. The first line of its
// postmaster.pid is its process id.
const databaseIsRunningIn = async (dir) => {
  const pid = Number.parseInt(await readFile(path.join(dir, "postmaster.pid"), "utf8").catch(() => ""), 10);
  return pid > 0 && isRunning(pid);
};

// Removes the folders of test processes that are gone: a file stopped at its
// time limit, or a run stopped by hand, cannot remove its own. Only names made
// above are touched. Returns how many it removed; one whose files are still
// held (Windows) is left for the next run.
export const removeLeftDirs = async (root = os.tmpdir()) => {
  let removed = 0;
  for (const name of await readdir(root)) {
    const maker = /^sentilow-(?:pg|mig)-(\d+)-[^-]+$/.exec(name)?.[1];
    if (!maker || isRunning(Number(maker))) continue;
    const dir = path.join(root, name);
    if (await databaseIsRunningIn(dir)) continue;
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed += 1;
    } catch {
      /* held: the next run tries again */
    }
  }
  return removed;
};
