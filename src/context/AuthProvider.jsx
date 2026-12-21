import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AuthContext } from "./contexts";
import { TOKEN_KEY, apiFetch, errorOf, readStoredToken, storeToken } from "../api/client";
import { GOOGLE_RESULT_MESSAGE, googleSignInMessage, takeGoogleVerifier } from "../utils/googleSignIn";

// Who is signed in (PLAN P4-1, from AppContext). `authStatus` is "checking"
// while a stored token waits for the server's answer, then "signed-in" or
// "signed-out", so a page opened directly (a reload, a shared link) can wait
// instead of saying "please sign in" to someone who is.
export const AuthProvider = ({ children }) => {
  const [authToken, setAuthToken] = useState(readStoredToken);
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

  // This tab takes the token another tab stored (or removed), without
  // storing it again.
  const followStoredToken = useCallback(() => {
    const token = readStoredToken();
    if (token === tokenRef.current) return false;
    tokenRef.current = token;
    setAuthToken(token);
    setCurrentUser(null);
    return true;
  }, []);

  // The signed-in user again from the server, e.g. once they have confirmed
  // their email address (PLAN P4-7). Kept only if still signed in as them.
  // Resolves once it is in.
  const refreshUser = useCallback(async () => {
    const token = tokenRef.current;
    if (!token) return;
    const res = await apiFetch("/api/auth/me", { token });
    if (res.ok && tokenRef.current === token) setCurrentUser(res.data.user);
  }, []);

  // The stored token's user, or signed out when the server refuses the token
  // (401). With no answer (offline, the server busy) the token is kept and
  // asked about again shortly: signing out here would sign out every tab.
  const [checkRound, setCheckRound] = useState(0);
  useEffect(() => {
    if (!authToken) return undefined;
    let current = true;
    let again = null;
    apiFetch("/api/auth/me", { token: authToken }).then((res) => {
      if (!current || tokenRef.current !== authToken) return;
      if (res.ok) setCurrentUser(res.data.user);
      else if (res.status === 401) {
        // Another tab may have stored a newer token meanwhile: follow it.
        if (readStoredToken() === authToken) applyToken(null);
        else followStoredToken();
      } else again = setTimeout(() => setCheckRound((round) => round + 1), 5000);
    });
    return () => {
      current = false;
      clearTimeout(again);
    };
  }, [authToken, applyToken, followStoredToken, checkRound]);

  // Signing in with Google (PLAN P5-1): the sign-in ends with a one-time code,
  // traded here with this browser's secret for the token. Resolves to
  // { success } or { success: false, message }.
  const finishGoogleSignIn = useCallback(
    async (code) => {
      const verifier = takeGoogleVerifier();
      const res = await apiFetch("/api/auth/google/exchange", { method: "POST", body: { code, verifier } });
      if (!res.ok) return { success: false, message: res.status === 0 ? errorOf(res) : googleSignInMessage(res.data.code) };
      applyToken(res.data.token, res.data.user);
      return { success: true };
    },
    [applyToken],
  );

  // Why the last Google sign-in did not finish, for the sign-in window to say.
  const [googleError, setGoogleError] = useState(null);
  const clearGoogleError = useCallback(() => setGoogleError(null), []);

  // Google sign-in runs in a popup (AuthModal). The popup ends on this site
  // (/signin/google) and hands its one-time code, or why it failed, to the tab
  // that opened it, which signs in here. Only messages from this site's own
  // origin are accepted.
  useEffect(() => {
    const onMessage = async (event) => {
      if (event.origin !== window.location.origin) return;
      const { type, code, error } = event.data || {};
      if (type !== GOOGLE_RESULT_MESSAGE) return;
      if (typeof code !== "string" || !code) {
        setGoogleError(googleSignInMessage(error));
        return;
      }
      const result = await finishGoogleSignIn(code);
      setGoogleError(result.success ? null : result.message);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [finishGoogleSignIn]);

  // Signing in or out in another tab of this site changes the stored token
  // (#96): this tab follows. A Google popup that could not reach this tab
  // (no window.opener) signs in itself, and this is how this tab learns of it.
  // The `storage` event fires only in the other tabs, never the one that
  // stored the token.
  useEffect(() => {
    const onStorage = (event) => {
      if (event.storageArea !== window.localStorage) return;
      if (event.key !== TOKEN_KEY && event.key !== null) return;
      if (followStoredToken() && tokenRef.current) setGoogleError(null);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [followStoredToken]);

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

  // A forgotten password (PLAN P5-3): a link to the address, if it has an
  // account (the answer does not say), then the new password with the link's
  // token, which signs this browser in. Resolve to { success, message } and
  // { success, status, message }.
  const requestPasswordReset = useCallback(async (email) => {
    const res = await apiFetch("/api/auth/password-reset/request", { method: "POST", body: { email } });
    if (!res.ok) return { success: false, message: errorOf(res, "The link could not be sent. Please try again.") };
    return { success: true, message: res.data.message };
  }, []);
  const resetPassword = useCallback(
    async (token, password) => {
      const res = await apiFetch("/api/auth/password-reset", { method: "POST", body: { token, password } });
      if (!res.ok) return { success: false, status: res.status, message: errorOf(res, "Your password could not be changed. Please try again.") };
      applyToken(res.data.token, res.data.user);
      return { success: true };
    },
    [applyToken],
  );

  // A request to the API as the signed-in user. Never throws (api/client.js).
  const apiRequest = useCallback((path, options = {}) => apiFetch(path, { ...options, token: authToken }), [authToken]);

  const authStatus = !authToken ? "signed-out" : currentUser ? "signed-in" : "checking";
  const isHost = Boolean(currentUser && ["host", "admin"].includes(currentUser.role));

  const value = useMemo(
    () => ({
      currentUser,
      authToken,
      authStatus,
      isHost,
      getToken,
      login,
      register,
      logout,
      refreshUser,
      apiRequest,
      finishGoogleSignIn,
      googleError,
      clearGoogleError,
      requestPasswordReset,
      resetPassword,
    }),
    [
      currentUser,
      authToken,
      authStatus,
      isHost,
      getToken,
      login,
      register,
      logout,
      refreshUser,
      apiRequest,
      finishGoogleSignIn,
      googleError,
      clearGoogleError,
      requestPasswordReset,
      resetPassword,
    ],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
