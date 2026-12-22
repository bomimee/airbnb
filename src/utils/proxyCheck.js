// Whether TRUST_PROXY fits the proxies in front of the API (PLAN P6-3, 2/4).
// Render does not document how many proxies stand in front of a service, so
// the host's own browser measures it after a deploy (ProxyCheck.jsx): one
// request as it is, and one that claims SPOOF_ADDRESS in X-Forwarded-For. The
// server answers each with how it saw the request (GET
// /api/host/request-address: `address` is Express's req.ip, `forwardedFor` the
// X-Forwarded-For entries, left to right).
//
// Each proxy adds the address it was reached from to X-Forwarded-For, so with
// k proxies a request arrives with k entries and the browser's address first.
// TRUST_PROXY=k is then right: the server reads the first entry, and a request
// that brings its own extra entry still gets its real address. With fewer the
// server sees a proxy (every visitor shares one address, and its limits); with
// more it believes whatever the request claims (anyone can skip the limits).

// From TEST-NET-2 (RFC 5737): never a real visitor's address.
export const SPOOF_ADDRESS = "198.51.100.7";
// The most hops the server accepts as a number (lib/clientAddress.js).
export const MAX_PROXY_HOPS = 3;

// { status, suggested, address, trustProxy }. status:
//   "ok"         the server reads the visitor's own address;
//   "no-proxy"   nothing in front of the server (local development);
//   "too-low"    it reads a proxy's address: set TRUST_PROXY to `suggested`;
//   "too-high"   it believes a claimed address: set it to `suggested`;
//   "too-many"   more proxies than a number can say (suggested > 3).
export const proxyVerdict = ({ normal, spoofed }) => {
  const chain = Array.isArray(normal?.forwardedFor) ? normal.forwardedFor : [];
  const suggested = chain.length;
  const base = { suggested, address: normal?.address ?? null, trustProxy: normal?.trustProxy ?? "" };
  let status;
  if (spoofed?.address === SPOOF_ADDRESS) status = "too-high";
  else if (chain.length === 0) status = "no-proxy";
  else if (normal?.address !== chain[0]) status = "too-low";
  else status = "ok";
  if ((status === "too-low" || status === "too-high") && suggested > MAX_PROXY_HOPS) status = "too-many";
  return { ...base, status };
};
