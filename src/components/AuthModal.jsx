import React, { useState, useContext, useEffect } from "react";
import { AppContext } from "../context/AppContextStore";
import { X } from "lucide-react";

export default function AuthModal({ isOpen, onClose }) {
  const { login, register, currentUser } = useContext(AppContext);
  const [mode, setMode] = useState("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // Google sign-in finishes in its popup, which hands the token to this tab
  // (AppContext). Close once this tab is signed in.
  useEffect(() => {
    if (isOpen && currentUser) onClose();
  }, [isOpen, currentUser, onClose]);

  if (!isOpen) return null;

  const startGoogleOAuth = () => {
    const oauthUrl = `${import.meta.env.VITE_API_BASE_URL || "http://localhost:4000"}/auth/google`;
    // Not "noopener": the popup must reach this tab (window.opener) to sign it
    // in. If popups are blocked, sign in in this tab instead.
    const popup = window.open(oauthUrl, "sentilow-google-sign-in", "width=500,height=700");
    if (!popup) window.location.assign(oauthUrl);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError("");
    setLoading(true);

    try {
      if (mode === "login") {
        const result = await login(email, password);
        if (!result.success) {
          setError(result.message || "Login failed.");
          setLoading(false);
          return;
        }
      } else {
        const result = await register(name, email, password);
        if (!result.success) {
          setError(result.message || "Registration failed.");
          setLoading(false);
          return;
        }
      }

      onClose();
    } catch (err) {
      setError("Authentication failed. Please try again.");
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        backgroundColor: "rgba(19, 46, 39, 0.4)",
        backdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: "20px",
      }}
    >
      <div
        className="card animate-fade-in"
        style={{
          width: "100%",
          maxWidth: "420px",
          position: "relative",
          boxShadow: "var(--shadow-lg)",
          backgroundColor: "var(--neutral-white)",
          padding: "36px 28px",
        }}
      >
        <button
          onClick={onClose}
          style={{
            position: "absolute",
            top: 16,
            right: 16,
            border: "none",
            background: "transparent",
            cursor: "pointer",
          }}
        >
          <X size={18} />
        </button>

        <div style={{ textAlign: "center", marginBottom: "18px" }}>
          <h3
            style={{
              fontSize: "22px",
              color: "var(--primary)",
              marginBottom: "6px",
            }}
          >
            {mode === "login" ? "Sign in" : "Create account"}
          </h3>
          <p style={{ color: "var(--gray-500)", fontSize: "13px" }}>
            {mode === "login"
              ? "Use your account to sign in, or continue with Google."
              : "Create a new host or guest account."}
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          style={{ display: "flex", gap: "12px", flexDirection: "column" }}
        >
          {mode === "register" && (
            <label style={{ fontSize: "13px", color: "var(--gray-700)" }}>
              Name
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="input"
                placeholder="Your name"
                style={{ marginTop: "8px" }}
                required
              />
            </label>
          )}
          <div
            style={{
              display: "grid",
              gridTemplateRows: "auto auto",
              gap: "12px",
            }}
          >
            <label
              style={{
                display: "grid",
                gridTemplateColumns: "80px 1fr",
                alignItems: "center",
                fontSize: "13px",
                color: "var(--gray-700)",
              }}
            >
              <span>Email</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="input"
                placeholder="you@example.com"
                style={{
                  padding: "12px",
                }}
                required
              />
            </label>

            <label
              style={{
                display: "grid",
                gridTemplateColumns: "80px 1fr",
                alignItems: "center",
                fontSize: "13px",
                color: "var(--gray-700)",
              }}
            >
              <span>Password</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="input"
                placeholder="Password"
                style={{
                  padding: "12px",
                }}
                required
              />
            </label>
          </div>

          {error && (
            <div
              style={{
                color: "var(--accent)",
                backgroundColor: "rgba(231, 111, 81, 0.12)",
                padding: "10px 12px",
                borderRadius: "10px",
                fontSize: "13px",
              }}
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary"
            style={{ padding: "12px", fontSize: "15px" }}
            disabled={loading}
          >
            {loading
              ? mode === "login"
                ? "Signing in..."
                : "Creating account..."
              : mode === "login"
                ? "Sign In"
                : "Register"}
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={startGoogleOAuth}
            style={{ padding: "12px", fontSize: "15px" }}
          >
            Continue with Google
          </button>

          <button
            type="button"
            className="btn btn-text"
            onClick={() => setMode(mode === "login" ? "register" : "login")}
            style={{ padding: "10px", fontSize: "14px" }}
          >
            {mode === "login"
              ? "Create an account"
              : "Already have an account? Sign in"}
          </button>
        </form>
      </div>
    </div>
  );
}
