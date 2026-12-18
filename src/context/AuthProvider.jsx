import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { AuthContext } from "./contexts";
import { apiFetch, errorOf, readStoredToken, storeToken } from "../api/client";

// What the Google sign-in popup posts to the tab that opened it.
const OAUTH_TOKEN_MESSAGE = "sentilow:google-sign-in-token";

// True when this window was opened by a page of this same site (the sign-in
// popup). Reading another origin's location throws, which means "no".
const openerOnThisSite = () => {
  try {
    return Boolean(window.opener && !window.opener.closed && window.opener.location.origin === window.location.origin);
  } catch {
    return false;
  }
};

// A token Google sign-in left in the address (/?token=...), when this window
// is not the popup (the popup hands it to its opener instead).
const tokenFromAddress = () => {
  const token = new URLSearchParams(window.location.search).get("token");
  return token && !openerOnThisSite() ? token : null;
};

// Who is signed in (PLAN P4-1, from AppContext). `authStatus` is "checking"
// while a stored token waits for the server's answer, then "signed-in" or
// "signed-out", so a page opened directly (a reload, a shared link) can wait
// instead of saying "please sign in" to someone who is.
export const AuthProvider = ({ children }) => {
  const [authToken, setAuthToken] = useState(() => {
    const fromAddress = tokenFromAddress();
    if (fromAddress) storeToken(fromAddress);
    return fromAddress || readStoredToken();
  });
  const [currentUser, setCurrentUser] = useState(null);
  // Set at once (not only after the next render) so an answer to a request
  // made with an older token can tell it is stale.
  const tokenRef = useRef(authToken);
  const getToken = useCallback(() => tokenRef.current, []);

  const applyToken = useCallback((token, user = null) => {
    tokenRef.current = token;
    storeToken(token);
    setAuthToken(token);
    setCurrentUser(user);
  }, []);

  const logout = useCallback(() => applyToken(null), [applyToken]);

  // The signed-in user again from the server, e.g. once they have confirmed
  // their email address (PLAN P4-7). Kept only if still signed in as them.
  // Resolves once it is in.
  const refreshUser = useCallback(async () => {
    const token = tokenRef.current;
    if (!token) return;
    const res = await apiFetch("/api/auth/me", { token });
    if (res.ok && tokenRef.current === token) setCurrentUser(res.data.user);
  }, []);

  // The stored token's user, or signed out when the server refuses it.
  useEffect(() => {
    if (!authToken) return undefined;
    let current = true;
    apiFetch("/api/auth/me", { token: authToken }).then((res) => {
      if (!current || tokenRef.current !== authToken) return;
      if (res.ok) setCurrentUser(res.data.user);
      else applyToken(null);
    });
    return () => {
      current = false;
    };
  }, [authToken, applyToken]);

  // Google sign-in runs in a popup (AuthModal). The popup ends on this site
  // with ?token=... and hands the token to the tab that opened it, which
  // signs in here. Only messages from this site's own origin are accepted.
  useEffect(() => {
    const onMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      const { type, token } = event.data || {};
      if (type !== OAUTH_TOKEN_MESSAGE || typeof token !== "string" || !token) return;
      applyToken(token);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [applyToken]);

  // The popup passes its token on and closes; any other window drops it from
  // the address (it was read when this provider started).
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const token = params.get("token");
    if (!token) return;
    if (openerOnThisSite()) {
      window.opener.postMessage({ type: OAUTH_TOKEN_MESSAGE, token }, window.location.origin);
      window.close();
      return;
    }
    params.delete("token");
    const search = params.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash }, { replace: true });
  }, [location, navigate]);

  const signIn = useCallback(
    async (path, body, failure) => {
      const res = await apiFetch(path, { method: "POST", body });
      if (!res.ok) return { success: false, message: errorOf(res, failure) };
      applyToken(res.data.token, res.data.user);
      // After signing up: whether the email that confirms the address went out.
      return { success: true, user: res.data.user, verificationEmailSent: res.data.verificationEmailSent };
    },
    [applyToken],
  );
  const login = useCallback((email, password) => signIn("/api/auth/login", { email, password }, "Login failed"), [signIn]);
  const register = useCallback(
    (name, email, password) => signIn("/api/auth/register", { name, email, password }, "Registration failed"),
    [signIn],
  );

  // A request to the API as the signed-in user. Never throws (api/client.js).
  const apiRequest = useCallback((path, options = {}) => apiFetch(path, { ...options, token: authToken }), [authToken]);

  const authStatus = !authToken ? "signed-out" : currentUser ? "signed-in" : "checking";
  const isHost = Boolean(currentUser && ["host", "admin"].includes(currentUser.role));

  const value = useMemo(
    () => ({ currentUser, authToken, authStatus, isHost, getToken, login, register, logout, refreshUser, apiRequest }),
    [currentUser, authToken, authStatus, isHost, getToken, login, register, logout, refreshUser, apiRequest],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
