// PLAN #125: the commands scripts/harness/guard.mjs stops, checked without
// running the hook (the hook also reads .env, which tests never do). The
// guard is a guardrail against accidents, not a security boundary: these are
// the ways the agent may type the commands, quoted or not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runsLaunchReset, touchesEnvDb } from "../scripts/harness/guardRules.mjs";

test("commands that use the database in .env are recognised, quoted or not (#125)", () => {
  for (const cmd of [
    "npm run migrate",
    'npm run "migrate"',
    "npm run 'migrate' -- --status",
    'npm.cmd run-script "create-host" -- --email host@example.test',
    "npm --silent run 'move-photos'",
    'npm run "server"',
    "cd app && npm run migrate",
    "node server.js",
    'node "scripts/migrate.mjs"',
    "node --env-file=.env scripts/create-host.mjs",
    "node.exe C:/app/scripts/move-photos-to-storage.mjs --apply",
    "npm run copy-photos",
    'npm run "copy-photos"',
    "node scripts/copy-photos-to-local.mjs",
    "npm run close-account -- --email guest@example.test",
    'npm run "close-account" -- --email guest@example.test --apply',
    "node scripts/close-account.mjs --email guest@example.test",
  ]) {
    assert.equal(touchesEnvDb(cmd), true, cmd);
  }
  for (const cmd of [
    "npm run dev:local",
    "npm test",
    "npm run verify",
    "npm run e2e",
    "npx eslint scripts/migrate.mjs",
    "git add scripts/create-host.mjs",
    "node --test tests/accountClose.test.js",
    "npx eslint scripts/close-account.mjs",
    "npx eslint scripts/copy-photos-to-local.mjs",
  ]) {
    assert.equal(touchesEnvDb(cmd), false, cmd);
  }
});

test("the launch reset is recognised, quoted or not", () => {
  for (const cmd of [
    "npm run reset-for-launch",
    'npm run "reset-for-launch" -- --apply',
    "node scripts/reset-for-launch.mjs",
    "node 'scripts/reset-for-launch.mjs' --apply",
  ]) {
    assert.equal(runsLaunchReset(cmd), true, cmd);
  }
  for (const cmd of ["npm test -- tests/launchReset.test.js", "npx eslint scripts/reset-for-launch.mjs"]) {
    assert.equal(runsLaunchReset(cmd), false, cmd);
  }
});
