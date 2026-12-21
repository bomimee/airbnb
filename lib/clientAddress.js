// The guest's network address, for limits per address (PLAN P1-8).
import { isIPv4, isIPv6 } from "node:net";

// More proxies in front of the server than this is a mistake: each one more
// lets a guest choose the address the server sees.
const MAX_PROXY_HOPS = 3;

// Which proxies' X-Forwarded-For the server believes (Express "trust proxy").
// Limits per address need the guest's address, not that of the hosting's
// proxy in front of the server, which would put every guest under one limit.
// TRUST_PROXY:
//   unset or empty   the direct connection is the guest (no proxy);
//   a number n       n proxies in front of the server (1 to 3; e.g. 1 behind
//                    one CDN or load balancer);
//   names and CIDRs  e.g. "loopback" or "10.0.0.0/8, 172.16.0.0/12": proxies
//                    at those addresses.
// Settings that believe any X-Forwarded-For ("true", a /0 range, many hops)
// are refused: a guest could then send a new address with every request and
// never reach a limit. These are the common mistakes only; other ways to write
// "every address" (netmasks, two /1 ranges) are not caught.
export const trustProxySetting = (value) => {
  const text = String(value ?? "").trim();
  if (text === "") return false;
  if (/^\d+$/.test(text)) {
    const hops = Number(text);
    if (hops > MAX_PROXY_HOPS) throw new Error(`TRUST_PROXY must be at most ${MAX_PROXY_HOPS} proxies, not ${hops}`);
    return hops;
  }
  if (/^(true|false|yes|no|on|off)$/i.test(text)) {
    throw new Error("TRUST_PROXY must be a number of proxies or their addresses (e.g. 1 or loopback), not true/false");
  }
  const parts = text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.some((part) => /\/0+$/.test(part))) {
    throw new Error("TRUST_PROXY must not trust every address (a /0 range)");
  }
  return parts;
};

// TRUST_PROXY as the server reads it. A deployed site (an https
// FRONTEND_ORIGIN) must set it, 0 when nothing is in front of the server:
// left unset behind a proxy, every guest has the proxy's address and shares
// every limit per address (sign-in, emailed links, the calendar export the
// channels read), so one person could block them all (P5-2 review).
export const trustProxyFromEnv = (env) => {
  const value = String(env.TRUST_PROXY ?? "").trim();
  if (value === "" && /^https:\/\//i.test(String(env.FRONTEND_ORIGIN ?? "").trim())) {
    throw new Error(
      "TRUST_PROXY must be set on a deployed site (FRONTEND_ORIGIN is https): the number of proxies in front of the server (e.g. 1), their addresses, or 0 for none. See .env.example.",
    );
  }
  return trustProxySetting(value);
};

// IPv6 text → its eight groups, lower case without leading zeros.
const ipv6Groups = (address) => {
  let text = address.toLowerCase();
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number);
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = rest === undefined ? null : rest ? rest.split(":") : [];
  const groups = right === null ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return groups.map((group) => group.replace(/^0+(?=.)/, ""));
};

// The key a limit counts an address under: an IPv4 address as it is (also
// when written as ::ffff:a.b.c.d), an IPv6 address by its /64 network, since
// one connection or server usually gets a whole /64 and could otherwise use a
// new address for every request.
export const limitSubjectOf = (address) => {
  // Some proxies add the port: 203.0.113.5:4444, [2001:db8::5]:4444.
  const text = String(address ?? "")
    .trim()
    .replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
    .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1")
    .replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text);
  if (mapped && isIPv4(mapped[1])) return mapped[1];
  if (isIPv4(text)) return text;
  if (!isIPv6(text)) return "unknown";
  return `${ipv6Groups(text).slice(0, 4).join(":")}::/64`;
};
