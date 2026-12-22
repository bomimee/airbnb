// PLAN P6-1 (#98): what the server remembers about request limits per address,
// so a flood from one address is turned away before the database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLimitMemory } from "../lib/limitMemory.js";

const clock = () => {
  let time = 1_000_000;
  return { now: () => time, pass: (seconds) => (time += seconds * 1000) };
};

test("a refusal is remembered for at most a minute, with the wait the database named", () => {
  const { now, pass } = clock();
  const memory = createLimitMemory({ now });
  assert.equal(memory.refusedFor("login-ip:203.0.113.1"), 0);
  memory.rememberRefusal("login-ip:203.0.113.1", 30);
  assert.equal(memory.refusedFor("login-ip:203.0.113.1"), 30);
  assert.equal(memory.refusedFor("login-ip:203.0.113.2"), 0, "another address");
  assert.equal(memory.refusedFor("register-ip:203.0.113.1"), 0, "another limit");
  pass(29.5);
  assert.equal(memory.refusedFor("login-ip:203.0.113.1"), 1);
  pass(0.5);
  assert.equal(memory.refusedFor("login-ip:203.0.113.1"), 0, "ended: the database is asked again");
  assert.equal(memory.size().refused, 0);

  memory.rememberRefusal("signup-ip:203.0.113.1", 3600);
  assert.equal(memory.refusedFor("signup-ip:203.0.113.1"), 3600, "Retry-After is the database's");
  pass(59);
  assert.equal(memory.refusedFor("signup-ip:203.0.113.1"), 3541);
  pass(1);
  assert.equal(memory.refusedFor("signup-ip:203.0.113.1"), 0, "a slot given back meanwhile is seen within a minute");
  memory.rememberRefusal("signup-ip:203.0.113.3", 0);
  assert.equal(memory.refusedFor("signup-ip:203.0.113.3"), 1);
});

test("only so many requests of one address wait for the database at once", () => {
  const memory = createLimitMemory({ maxWaiting: 2 });
  assert.equal(memory.enter("login-ip:a"), true);
  assert.equal(memory.enter("login-ip:a"), true);
  assert.equal(memory.enter("login-ip:a"), false, "the third is told the server is busy");
  assert.equal(memory.enter("login-ip:b"), true, "another address");
  memory.leave("login-ip:a");
  assert.equal(memory.enter("login-ip:a"), true, "one answered, one more may ask");
  memory.leave("login-ip:a");
  memory.leave("login-ip:a");
  memory.leave("login-ip:b");
  assert.equal(memory.size().waiting, 0, "nothing kept once all are answered");
});

test("many addresses do not make the memory grow without end", () => {
  const { now, pass } = clock();
  const memory = createLimitMemory({ now, maxAddresses: 3 });
  memory.rememberRefusal("a", 10);
  memory.rememberRefusal("b", 50);
  memory.rememberRefusal("c", 50);
  pass(20);
  memory.rememberRefusal("d", 50);
  assert.equal(memory.size().refused, 3, "the ended refusal made room");
  assert.equal(memory.refusedFor("b"), 30);
  memory.rememberRefusal("e", 50);
  assert.equal(memory.size().refused, 3);
  assert.equal(memory.refusedFor("b"), 0, "then the oldest goes");
  assert.equal(memory.refusedFor("e"), 50);
});
