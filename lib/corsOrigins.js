// Which sites may call the API from a browser (PLAN P5-2). CORS_ORIGIN holds
// one origin or several separated by commas (e.g. the site with and without
// www). Each must be a bare http(s) origin; "*", a path or anything else stops
// the server at start, as a missing JWT secret does. Unset: the local front end.
export const DEFAULT_CORS_ORIGIN = "http://localhost:5173";

export const corsOriginsFrom = (value) => {
  const entries = String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return [DEFAULT_CORS_ORIGIN];
  return entries.map((entry) => {
    let url = null;
    try {
      url = new URL(entry);
    } catch {
      /* not a URL */
    }
    const bare = url && ["http:", "https:"].includes(url.protocol) && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
    if (!bare || /[?#]$/.test(entry)) {
      throw new Error(`CORS_ORIGIN: "${entry}" is not an origin like https://example.com (no "*", path or query). Separate several with commas.`);
    }
    return url.origin;
  });
};
