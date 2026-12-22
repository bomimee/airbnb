// PLAN P6-4: the contact email and house rules, which anyone reads and the
// host edits (routes/site.js, migration 031).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv } from "./helpers/testEnv.js";
import { DEFAULT_CONTACT_EMAIL, HOUSE_RULES_MAX, HOUSE_RULE_MAX_LENGTH } from "../lib/site.js";

let env;
let host;
let admin;
let guest;

before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
  admin = await env.createUser({ role: "admin" });
  guest = await env.createUser();
});
after(() => env?.stop());

const read = () => env.api("/api/site-settings");
const save = (token, body) => env.api("/api/site-settings", { method: "PUT", token, body });

test("anyone reads the settings; they start as the footer had them", async () => {
  const res = await read();
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { contactEmail: "contact@sentilowbali.com", houseRules: ["No smoking inside the villas."] });
  // The site falls back to the same address when it cannot load them.
  assert.equal(DEFAULT_CONTACT_EMAIL, res.json.contactEmail);
});

test("the host saves both: the address and rules are trimmed and blank rules left out", async () => {
  const res = await save(host.token, {
    contactEmail: "  stay@example.test ",
    houseRules: ["  Quiet hours from 10 PM.  ", "", "   ", "No parties or events."],
  });
  assert.equal(res.status, 200, res.text);
  const expected = { contactEmail: "stay@example.test", houseRules: ["Quiet hours from 10 PM.", "No parties or events."] };
  assert.deepEqual(res.json, expected);
  assert.deepEqual((await read()).json, expected);

  const byAdmin = await save(admin.token, { contactEmail: "office@example.test", houseRules: ["No pets."] });
  assert.equal(byAdmin.status, 200, byAdmin.text);
  assert.deepEqual((await read()).json, { contactEmail: "office@example.test", houseRules: ["No pets."] });
});

test("guests and visitors cannot change them", async () => {
  const before = (await read()).json;
  const body = { contactEmail: "evil@example.test", houseRules: ["Anything goes."] };
  assert.equal((await save(guest.token, body)).status, 403);
  assert.equal((await save(null, body)).status, 401);
  assert.deepEqual((await read()).json, before);
});

test("wrong input is a 400 and changes nothing", async () => {
  const before = (await read()).json;
  const good = { contactEmail: "stay@example.test", houseRules: ["No pets."] };
  const cases = [
    [{ ...good, contactEmail: "not an address" }, /contactEmail/],
    [{ ...good, contactEmail: `${"a".repeat(250)}@example.test` }, /contactEmail/],
    [{ houseRules: good.houseRules }, /contactEmail/],
    [{ ...good, houseRules: "No pets." }, /houseRules/],
    [{ ...good, houseRules: ["", "  "] }, /at least one rule/],
    [{ ...good, houseRules: Array.from({ length: HOUSE_RULES_MAX + 1 }, (_, i) => `Rule ${i}`) }, /at most 30 rules/],
    [{ ...good, houseRules: ["x".repeat(HOUSE_RULE_MAX_LENGTH + 1)] }, /at most 300 characters/],
    [{ ...good, houseRules: [42] }, /houseRules/],
    // One line of text each: the host's form splits rules at line breaks.
    [{ ...good, houseRules: ["No pets.\nNo parties."] }, /one line of text/],
    [{ ...good, houseRules: ["No\u0000pets."] }, /one line of text/],
    [{ ...good, houseRules: ["No\u0007pets."] }, /one line of text/],
    [{ ...good, houseRules: ["No\ud800pets."] }, /one line of text/],
  ];
  for (const [body, message] of cases) {
    const res = await save(host.token, body);
    assert.equal(res.status, 400, `${JSON.stringify(body).slice(0, 80)}: ${res.text}`);
    assert.match(res.json.error, message);
  }
  assert.deepEqual((await read()).json, before);
});

test("the settings come back if their row is gone", async () => {
  await env.pool.query("DELETE FROM site_settings");
  const res = await read();
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { contactEmail: DEFAULT_CONTACT_EMAIL, houseRules: ["No smoking inside the villas."] });

  await env.pool.query("DELETE FROM site_settings");
  const saved = await save(host.token, { contactEmail: "stay@example.test", houseRules: ["No pets."] });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual((await read()).json, { contactEmail: "stay@example.test", houseRules: ["No pets."] });
  assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM site_settings")).rows[0].n, 1);
});
