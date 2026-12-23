// The one way the browser talks to the API (PLAN P4-1): the base URL, the
// signed-in user's token, and one answer shape for success and failure.

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://localhost:4000";

export const NETWORK_ERROR = "Could not reach the server. Please check your connection.";
export const TIMEOUT_ERROR = "The server took too long to answer.";

export const apiUrl = (path) => `${API_BASE_URL}${path}`;

// Never throws: { ok, status, data }. `data` is the parsed JSON body ({} when
// there is none, or it is not JSON); status 0 means no whole answer came (the
// server could not be reached, or the connection broke while the body was
// coming), with data.error saying so. `body` is sent as JSON; `token` signs the request;
// `headers` are added to the request (the host's proxy check, P6-3).
// `signal` ends the request: one from AbortSignal.timeout gives up waiting
// (#149), which is status 0 as well, with data.error saying it took too long.
export const apiFetch = async (path, { method = "GET", body, token, headers = {}, signal } = {}) => {
  try {
    const response = await fetch(apiUrl(path), {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    // A body that stops coming (given up, or the connection broke) is no
    // answer, so reading it throws; a body that is not JSON is {}.
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    return { ok: response.ok, status: response.status, data: data ?? {} };
  } catch (error) {
    // Some browsers end an aborted request with an AbortError whatever the
    // reason: the signal says whether it was the time limit.
    const timedOut = error?.name === "TimeoutError" || (signal?.aborted && signal.reason?.name === "TimeoutError");
    return { ok: false, status: 0, data: { error: timedOut ? TIMEOUT_ERROR : NETWORK_ERROR } };
  }
};

// The server's reason for a failed answer, else `fallback`.
export const errorOf = (res, fallback) => res.data?.error || fallback;

// The sign-in token, kept across reloads in this browser.
export const TOKEN_KEY = "sentilow_auth_token";
export const readStoredToken = () => localStorage.getItem(TOKEN_KEY);
export const storeToken = (token) => {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
};
