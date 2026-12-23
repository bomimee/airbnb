// Downloads another channel's iCal feed (PLAN P1-7). The URL comes from the
// host, and the server fetches it, so it must not become a way to reach the
// server's own network (SSRF): only http(s) on the default port, no user:pass@,
// and every address the name resolves to must be a public one. The check runs
// in the socket's own DNS lookup, so the address that was checked is the one
// connected to (a name that resolves differently a second time gains nothing).
// Redirects are followed by hand, each hop checked again.
import { Buffer } from "node:buffer";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

export class FeedError extends Error {}

export const MAX_FEED_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;

// Special-purpose ranges (IANA registries): private, loopback, link-local,
// carrier NAT, documentation, benchmarking, multicast, reserved, and IPv6
// forms that carry an IPv4 address (mapped, compatible, NAT64, 6to4, Teredo).
// Two lists: a BlockList holding an IPv6 rule for the IPv4-mapped range
// matches every IPv4 address.
const notPublicV4 = new net.BlockList();
const notPublicV6 = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  notPublicV4.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 8], // unspecified, loopback, IPv4-compatible, IPv4-mapped (all reserved)
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48],
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments, Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local
  ["ff00::", 8], // multicast
]) {
  notPublicV6.addSubnet(address, prefix, "ipv6");
}

// True only for an IP address on the public internet.
export const isPublicAddress = (address) => {
  const family = net.isIP(address);
  if (family === 0) return false;
  try {
    return family === 4 ? !notPublicV4.check(address, "ipv4") : !notPublicV6.check(address, "ipv6");
  } catch {
    return false;
  }
};

const LOCAL_NAMES = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i;

// The URL a host may register, or a FeedError saying why not. Names are only
// resolved when the feed is fetched.
export const checkFeedUrl = (value) => {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new FeedError("Enter the full calendar address, starting with https://");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new FeedError("The calendar address must start with https:// or http://");
  }
  if (url.username || url.password) throw new FeedError("The calendar address must not contain a user name or password");
  if (url.port !== "") throw new FeedError("The calendar address must use the standard port");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) ? !isPublicAddress(host) : LOCAL_NAMES.test(host) || !host.includes(".")) {
    throw new FeedError("The calendar address must be a public internet address");
  }
  return url;
};

// The socket's lookup: resolves every address and refuses them all if one is
// not public. `resolve` is dns.lookup; tests pass their own.
export const makePublicOnlyLookup = (resolve = dns.lookup) => (hostname, options, callback) => {
  resolve(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) {
      return callback(new FeedError("The calendar address must be a public internet address"));
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
};

export const publicOnlyLookup = makePublicOnlyLookup();

// Where a redirect from `from` to `location` (a Location header) leads, checked
// like the first address.
export const redirectTarget = (from, location) => {
  let next;
  try {
    next = new URL(location, from);
  } catch {
    throw new FeedError("The calendar redirects to an invalid address");
  }
  return checkFeedUrl(next.href);
};

const STOPPED = "The sync was stopped";

const requestOnce = (url, deadline, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new FeedError(STOPPED));
    const client = url.protocol === "https:" ? https : http;
    const request = client.request(
      url,
      {
        method: "GET",
        agent: false,
        lookup: publicOnlyLookup,
        headers: {
          "User-Agent": "Sentilow-Calendar-Sync/1.0",
          Accept: "text/calendar, text/plain;q=0.9, */*;q=0.1",
        },
      },
      (response) => {
        const { statusCode, headers } = response;
        if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
          response.resume();
          return resolve({ redirect: headers.location });
        }
        if (statusCode !== 200) {
          response.resume();
          return reject(new FeedError(`The calendar answered HTTP ${statusCode}`));
        }
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_FEED_BYTES) {
            request.destroy(new FeedError("The calendar is larger than 2 MB"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve({ body: Buffer.concat(chunks).toString("utf8") }));
        response.on("error", reject);
      },
    );
    const timer = setTimeout(() => request.destroy(new FeedError("The calendar did not answer in time")), Math.max(0, deadline - Date.now()));
    const stop = () => request.destroy(new FeedError(STOPPED));
    signal?.addEventListener("abort", stop, { once: true });
    request.on("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    });
    request.on("error", (error) => reject(error instanceof FeedError ? error : new FeedError(`Could not reach the calendar (${error.code || error.message})`)));
    request.end();
  });

// The feed's text. Throws FeedError for anything but a 200 within the limits,
// and when `signal` is aborted (the server stops, #127) before or during it.
export const fetchFeed = async (address, { signal } = {}) => {
  let url = checkFeedUrl(address);
  const deadline = Date.now() + TIMEOUT_MS;
  for (let hops = 0; ; hops += 1) {
    const result = await requestOnce(url, deadline, signal);
    if (result.body !== undefined) return result.body;
    if (hops >= MAX_REDIRECTS) throw new FeedError("The calendar redirects too many times");
    url = redirectTarget(url, result.redirect);
  }
};
