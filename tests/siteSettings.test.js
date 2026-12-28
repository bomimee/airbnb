// PLAN P6-4: the contact email and house rules, which anyone reads and the
// host edits (routes/site.js, migration 031); and the footer's phone number
// and Instagram and Facebook pages (#128, migration 032), empty until the host
// gives them.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv } from "./helpers/testEnv.js";
import { DEFAULT_CONTACT_EMAIL, HOUSE_RULES_MAX, HOUSE_RULE_MAX_LENGTH, instagramHandle } from "../lib/site.js";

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
const NO_LINKS = { contactPhone: "", instagramUrl: "", facebookUrl: "" };
const save = (token, body) => env.api("/api/site-settings", { method: "PUT", token, body });

test("anyone reads the settings; they start as the footer had them", async () => {
  const res = await read();
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, {
    contactEmail: "contact@sentilowbali.com",
    houseRules: ["No smoking inside the villas."],
    // Not the number the footer used to show, which nobody had confirmed (#128).
    ...NO_LINKS,
  });
  // The site falls back to the same address when it cannot load them.
  assert.equal(DEFAULT_CONTACT_EMAIL, res.json.contactEmail);
});

test("the host saves both: the address and rules are trimmed and blank rules left out", async () => {
  const res = await save(host.token, {
    contactEmail: "  stay@example.test ",
    houseRules: ["  Quiet hours from 10 PM.  ", "", "   ", "No parties or events."],
  });
  assert.equal(res.status, 200, res.text);
  const expected = { contactEmail: "stay@example.test", houseRules: ["Quiet hours from 10 PM.", "No parties or events."], ...NO_LINKS };
  assert.deepEqual(res.json, expected);
  assert.deepEqual((await read()).json, expected);

  const byAdmin = await save(admin.token, { contactEmail: "office@example.test", houseRules: ["No pets."] });
  assert.equal(byAdmin.status, 200, byAdmin.text);
  assert.deepEqual((await read()).json, { contactEmail: "office@example.test", houseRules: ["No pets."], ...NO_LINKS });
});

test("the host sets the phone number and social pages, trimmed; leaving one out keeps it; an empty one clears it (#128)", async () => {
  const base = { contactEmail: "stay@example.test", houseRules: ["No pets."] };
  const res = await save(host.token, {
    ...base,
    contactPhone: "  +62 812-3456-7890 ",
    instagramUrl: " https://www.instagram.com/sentilow.bali ",
    facebookUrl: "https://facebook.com/sentilowbali",
  });
  assert.equal(res.status, 200, res.text);
  const links = {
    contactPhone: "+62 812-3456-7890",
    instagramUrl: "https://www.instagram.com/sentilow.bali",
    facebookUrl: "https://facebook.com/sentilowbali",
  };
  assert.deepEqual(res.json, { ...base, ...links });
  assert.deepEqual((await read()).json, { ...base, ...links });

  // A screen from before #128 sends only the email and rules: the rest stays.
  const older = await save(host.token, { ...base, contactEmail: "office@example.test" });
  assert.equal(older.status, 200, older.text);
  assert.deepEqual((await read()).json, { ...base, contactEmail: "office@example.test", ...links });

  const cleared = await save(host.token, { ...base, contactPhone: "", instagramUrl: "  ", facebookUrl: "" });
  assert.equal(cleared.status, 200, cleared.text);
  assert.deepEqual((await read()).json, { ...base, ...NO_LINKS });

  // Other ways people write a number, and Facebook's other addresses.
  for (const [field, value] of [
    ["contactPhone", "(0361) 789 2234"],
    ["contactPhone", "+62.812.3456.7890"],
    ["contactPhone", "081234567890"],
    ["instagramUrl", "https://instagram.com/sentilow"],
    ["facebookUrl", "https://www.facebook.com/profile.php?id=100000000000000"],
    ["facebookUrl", "https://m.facebook.com/sentilowbali"],
    ["facebookUrl", "https://fb.me/sentilowbali"],
  ]) {
    const ok = await save(host.token, { ...base, [field]: value });
    assert.equal(ok.status, 200, `${field} ${value}: ${ok.text}`);
    assert.equal((await read()).json[field], value);
  }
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
    // #128: a phone number of digits, spaces and + - ( ) . (6 to 15 digits)...
    [{ ...good, contactPhone: "call us" }, /contactPhone/],
    [{ ...good, contactPhone: "12345" }, /contactPhone/],
    [{ ...good, contactPhone: "1".repeat(16) }, /contactPhone/],
    [{ ...good, contactPhone: "+62 812 3456 7890 ext 2" }, /contactPhone/],
    [{ ...good, contactPhone: "62+812345678" }, /contactPhone/],
    [{ ...good, contactPhone: `+62 ${"1 ".repeat(20)}` }, /contactPhone/],
    [{ ...good, contactPhone: 6281234567890 }, /contactPhone/],
    // ...and https pages on Instagram and Facebook.
    [{ ...good, instagramUrl: "instagram.com/sentilow" }, /instagramUrl/],
    [{ ...good, instagramUrl: "http://instagram.com/sentilow" }, /instagramUrl/],
    [{ ...good, instagramUrl: "javascript:alert(1)" }, /instagramUrl/],
    [{ ...good, instagramUrl: "https://facebook.com/sentilow" }, /instagramUrl/],
    [{ ...good, instagramUrl: "https://instagram.com.evil.test/sentilow" }, /instagramUrl/],
    [{ ...good, instagramUrl: "https://user:pw@instagram.com/sentilow" }, /instagramUrl/],
    [{ ...good, instagramUrl: `https://instagram.com/${"a".repeat(300)}` }, /instagramUrl/],
    [{ ...good, instagramUrl: "https://instagram.com/sentilow page" }, /instagramUrl/],
    // Spellings the URL parser takes but the database refuses (not a 500).
    [{ ...good, instagramUrl: "HTTPS://www.instagram.com/sentilow" }, /instagramUrl/],
    [{ ...good, instagramUrl: "https:instagram.com/sentilow" }, /instagramUrl/],
    [{ ...good, instagramUrl: "https:\\\\instagram.com\\sentilow" }, /instagramUrl/],
    [{ ...good, instagramUrl: "https://help.instagram.com/sentilow" }, /instagramUrl/],
    // Facebook's redirector to other sites.
    [{ ...good, facebookUrl: "https://l.facebook.com/l.php?u=https%3A%2F%2Fevil.test" }, /facebookUrl/],
    [{ ...good, facebookUrl: "https://instagram.com/sentilow" }, /facebookUrl/],
    [{ ...good, facebookUrl: "https://notfacebook.com/sentilow" }, /facebookUrl/],
    [{ ...good, facebookUrl: "ftp://facebook.com/sentilow" }, /facebookUrl/],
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
  assert.deepEqual(res.json, { contactEmail: DEFAULT_CONTACT_EMAIL, houseRules: ["No smoking inside the villas."], ...NO_LINKS });

  await env.pool.query("DELETE FROM site_settings");
  const saved = await save(host.token, { contactEmail: "stay@example.test", houseRules: ["No pets."] });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual((await read()).json, { contactEmail: "stay@example.test", houseRules: ["No pets."], ...NO_LINKS });
  assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM site_settings")).rows[0].n, 1);
});

// The footer's Contact list names the Instagram account (#181).
test("the Instagram account's name is read from the address the host gave", () => {
  for (const [url, handle] of [
    ["https://www.instagram.com/villasentilow", "@villasentilow"],
    ["https://instagram.com/villasentilow/", "@villasentilow"],
    // As the app's share button copies it.
    ["https://www.instagram.com/villasentilow?igsh=abc123&utm_source=qr", "@villasentilow"],
    ["https://www.instagram.com/sentilow.bali_2", "@sentilow.bali_2"],
    // No account to name: the site's own page, a post, not a user name.
    ["https://www.instagram.com/", null],
    ["https://www.instagram.com/p/Cxyz123/", null],
    ["https://www.instagram.com/villa%20sentilow", null],
    [`https://www.instagram.com/${"a".repeat(31)}`, null],
    ["", null],
    ["not a page", null],
  ]) {
    assert.equal(instagramHandle(url), handle, url);
  }
});
