// The host's TRUST_PROXY check (PLAN P6-3, 2/4). The verdict is checked
// against Express's own reading of X-Forwarded-For: a small app per setting,
// with 1 to 3 proxies played by the request's header (the connection itself
// comes from 127.0.0.1, the nearest proxy). Then the endpoint on the real app.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { requestAddressReport } from "../lib/requestAddress.js";
import { trustProxySetting } from "../lib/clientAddress.js";
import { MAX_PROXY_HOPS, SPOOF_ADDRESS, proxyVerdict } from "../src/utils/proxyCheck.js";
import { startTestEnv } from "./helpers/testEnv.js";

const VISITOR = "203.0.113.20";
// Addresses of the proxies between the visitor and the nearest one.
const PROXIES = ["10.1.0.1", "10.2.0.1"];

// What the server reports with TRUST_PROXY=`setting` for a request that came
// through `proxies` proxies and claimed `claimed` addresses of its own.
const reportFor = async (setting, proxies, claimed = []) => {
  const app = express();
  app.set("trust proxy", trustProxySetting(setting));
  app.get("/", (req, res) => res.json(requestAddressReport(req, { TRUST_PROXY: setting })));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const chain = [...claimed, VISITOR, ...PROXIES.slice(0, proxies - 1)];
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { "X-Forwarded-For": chain.join(", ") } });
    return await res.json();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

test("the verdict matches Express: right only when TRUST_PROXY is the number of proxies, and it says that number", async () => {
  for (let proxies = 1; proxies <= 3; proxies += 1) {
    for (const setting of ["", "0", "1", "2", "3"]) {
      const verdict = proxyVerdict({
        normal: await reportFor(setting, proxies),
        spoofed: await reportFor(setting, proxies, [SPOOF_ADDRESS]),
      });
      const hops = setting === "" ? 0 : Number(setting);
      const expected = hops === proxies ? "ok" : hops < proxies ? "too-low" : "too-high";
      assert.equal(verdict.status, expected, `${proxies} proxies, TRUST_PROXY=${setting || "(empty)"}`);
      assert.equal(verdict.suggested, proxies);
      if (expected === "ok") assert.equal(verdict.address, VISITOR);
    }
  }
});

test("nothing in front of the server is local development; more proxies than a number can say is its own answer", () => {
  assert.equal(
    proxyVerdict({ normal: { address: "127.0.0.1", forwardedFor: [], trustProxy: "" }, spoofed: { address: "127.0.0.1" } }).status,
    "no-proxy",
  );
  const many = ["203.0.113.20", "10.0.0.1", "10.0.0.2", "10.0.0.3"];
  assert.equal(many.length, MAX_PROXY_HOPS + 1);
  assert.equal(
    proxyVerdict({ normal: { address: "10.0.0.3", forwardedFor: many, trustProxy: "3" }, spoofed: { address: "10.0.0.3" } }).status,
    "too-many",
  );
  // A believed claim is too high even with nothing else in front.
  assert.equal(
    proxyVerdict({ normal: { address: "127.0.0.1", forwardedFor: [], trustProxy: "loopback" }, spoofed: { address: SPOOF_ADDRESS } }).status,
    "too-high",
  );
});

let env;
before(async () => {
  env = await startTestEnv();
});
after(() => env?.stop());

test("GET /api/host/request-address: the host's own request as the server saw it; guests and strangers get nothing", async () => {
  const host = await env.createUser({ role: "host" });
  const guest = await env.createUser();

  assert.equal((await env.api("/api/host/request-address")).status, 401);
  assert.equal((await env.api("/api/host/request-address", { token: guest.token })).status, 403);

  // The test server trusts loopback (tests/helpers/testEnv.js): one proxy.
  const res = await env.api("/api/host/request-address", {
    token: host.token,
    headers: { "X-Forwarded-For": "203.0.113.20" },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(res.json).sort(), ["address", "connectionFrom", "forwardedFor", "trustProxy"]);
  assert.equal(res.json.address, "203.0.113.20");
  assert.deepEqual(res.json.forwardedFor, ["203.0.113.20"]);
  assert.equal(res.json.trustProxy, "loopback");
});
