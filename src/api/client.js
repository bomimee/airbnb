// The one way the browser talks to the API (PLAN P4-1): the base URL, the
// signed-in user's token, and one answer shape for success and failure.

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://localhost:4000";

export const NETWORK_ERROR = "Could not reach the server. Please check your connection.";

export const apiUrl = (path) => `${API_BASE_URL}${path}`;

// Never throws: { ok, status, data }. `data` is the parsed JSON body ({} when
// there is none); status 0 means the server could not be reached, with
// data.error saying so. `body` is sent as JSON; `token` signs the request;
// `headers` are added to the request (the host's proxy check, P6-3).
export const apiFetch = async (path, { method = "GET", body, token, headers = {} } = {}) => {
  try {
    const response = await fetch(apiUrl(path), {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data: data ?? {} };
  } catch {
    return { ok: false, status: 0, data: { error: NETWORK_ERROR } };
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
