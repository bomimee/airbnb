import { useCallback, useEffect, useState } from "react";
import { Link, Route, Routes, useLocation, useNavigationType, useParams } from "react-router";
import { AuthProvider } from "./context/AuthProvider";
import { VillasProvider } from "./context/VillasProvider";
import { BookingsProvider } from "./context/BookingsProvider";
import { CurrencyProvider } from "./context/CurrencyProvider";
import { useAuth, useVillas } from "./context/contexts";
import Navbar from "./components/Navbar";
import Footer from "./components/Footer";
import AuthModal from "./components/AuthModal";
import Home from "./views/Home";
import VillaDetails from "./views/VillaDetails";
import BookingEngine from "./views/BookingEngine";
import PaymentGateway from "./views/PaymentGateway";
import GuestDashboard from "./views/GuestDashboard";
import HostDashboard from "./views/HostDashboard";
import BookingView from "./views/BookingView";
import FindBooking from "./views/FindBooking";
import BookingAccess from "./views/BookingAccess";
import VerifyEmail from "./views/VerifyEmail";
import ResetPassword from "./views/ResetPassword";
import GoogleSignIn from "./views/GoogleSignIn";
import { CancellationPolicyPage, HouseRulesPage, PrivacyPage, TermsPage } from "./views/Policies";
import EmailConfirmBanner from "./components/EmailConfirmBanner";

// The site's pages (PLAN P4-1). Each has its own address, so a reload, the
// back button and a shared link open the same page:
//   /                        home and search
//   /villas/:villaId         a villa
//   /villas/:villaId/book    its booking calendar (?checkIn=&checkOut=&guests=)
//   /checkout/:bookingId     paying for a held stay
//   /bookings/:bookingNumber a booking's page, for its guest or the host
//   /bookings/find           finding a booking without signing in (P4-2)
//   /bookings/access#<token> a booking opened from the emailed link
//   /verify-email#<token>    confirming an email address (P4-7)
//   /account                 the guest's bookings
//   /host, /host/content, /host/revenue   the host's dashboard, content editor
//                            and revenue report (P7-2)
//   /cancellation-policy, /house-rules, /terms, /privacy   the policies (P6-4)
// The hosting must answer every path with index.html (Vite's dev server and
// preview do).

const pageNote = { padding: "80px 24px", textAlign: "center" };

function NotFound() {
  return (
    <div className="container" style={pageNote}>
      <h2 style={{ marginBottom: "12px" }}>Page not found</h2>
      <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>This page does not exist or has moved.</p>
      <Link className="btn btn-primary" to="/">
        Go to the home page
      </Link>
    </div>
  );
}

// A page for signed-in users (hosts only with `host`). While a stored sign-in
// is being checked it waits, so a reload does not ask to sign in again.
function RequireSignIn({ host = false, onOpenAuth, children }) {
  const { authStatus, isHost } = useAuth();
  if (authStatus === "checking") {
    return (
      <div className="container" style={pageNote}>
        <p>Checking your sign-in…</p>
      </div>
    );
  }
  if (authStatus === "signed-out") {
    return (
      <div className="container" style={pageNote}>
        <h2 style={{ marginBottom: "12px" }}>Please sign in</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>Sign in to see this page.</p>
        <button className="btn btn-primary" onClick={onOpenAuth}>
          Sign In
        </button>
      </div>
    );
  }
  if (host && !isHost) {
    return (
      <div className="container" style={pageNote}>
        <h2 style={{ marginBottom: "12px" }}>Host access only</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>This page is for the villas' host.</p>
        <Link className="btn btn-primary" to="/">
          Go to the home page
        </Link>
      </div>
    );
  }
  return children;
}

// A villa's page, once the villa list is in: an id that is not a villa is a
// missing page. Keyed by the villa, so moving to another villa starts fresh.
function VillaPage({ children }) {
  const { villaId } = useParams();
  const { villaIds, villasStatus } = useVillas();
  if (villasStatus === "loading") {
    return (
      <div className="container" style={pageNote}>
        <p>Loading villa details...</p>
      </div>
    );
  }
  if (villasStatus === "error") {
    return (
      <div className="container" style={pageNote}>
        <p>Could not load the villas. Please check your connection and reload the page.</p>
      </div>
    );
  }
  if (!villaIds.includes(villaId)) return <NotFound />;
  return <div key={villaId}>{children}</div>;
}

// The emailed-link page starts afresh for each link: a link opened in a tab
// already on this page changes only the address's #, which loads nothing.
function BookingAccessPage(props) {
  const { hash } = useLocation();
  return <BookingAccess key={hash} {...props} />;
}

// The same for the link that confirms an email address.
function VerifyEmailPage(props) {
  const { hash } = useLocation();
  return <VerifyEmail key={hash} {...props} />;
}

// And for the link that sets a new password (PLAN P5-3).
function ResetPasswordPage(props) {
  const { hash } = useLocation();
  return <ResetPassword key={hash} {...props} />;
}

// A new page starts at the top, or at the section its address names (#...).
// A page that only rewrites its own address (replace) stays where it is.
function ScrollManager() {
  const { pathname, hash } = useLocation();
  const navigationType = useNavigationType();
  useEffect(() => {
    if (navigationType === "REPLACE") return undefined;
    if (!hash) {
      window.scrollTo(0, 0);
      return undefined;
    }
    // The section may appear a moment later (the page is still loading).
    const timer = setTimeout(() => document.getElementById(hash.slice(1))?.scrollIntoView({ behavior: "smooth" }), 100);
    return () => clearTimeout(timer);
  }, [pathname, hash, navigationType]);
  return null;
}

function Layout() {
  const [authOpen, setAuthOpen] = useState(false);
  const openAuth = useCallback(() => setAuthOpen(true), []);
  const closeAuth = useCallback(() => setAuthOpen(false), []);
  const signedIn = (page, options) => (
    <RequireSignIn onOpenAuth={openAuth} {...options}>
      {page}
    </RequireSignIn>
  );

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        minHeight: "100vh",
        backgroundColor: "var(--neutral-light)",
      }}
    >
      <ScrollManager />
      <Navbar onOpenAuth={openAuth} />
      <EmailConfirmBanner />
      <main style={{ flex: 1 }}>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route
            path="/villas/:villaId"
            element={
              <VillaPage>
                <VillaDetails onOpenAuth={openAuth} />
              </VillaPage>
            }
          />
          <Route
            path="/villas/:villaId/book"
            element={
              <VillaPage>
                <BookingEngine onOpenAuth={openAuth} />
              </VillaPage>
            }
          />
          <Route path="/checkout/:bookingId" element={signedIn(<PaymentGateway />)} />
          <Route path="/bookings/find" element={<FindBooking />} />
          <Route path="/bookings/access" element={<BookingAccessPage onOpenAuth={openAuth} />} />
          <Route path="/bookings/:bookingNumber" element={<BookingView onOpenAuth={openAuth} />} />
          <Route path="/verify-email" element={<VerifyEmailPage onOpenAuth={openAuth} />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/signin/google" element={<GoogleSignIn onOpenAuth={openAuth} />} />
          <Route path="/account" element={signedIn(<GuestDashboard />)} />
          <Route path="/host/*" element={signedIn(<HostDashboard />, { host: true })} />
          <Route path="/cancellation-policy" element={<CancellationPolicyPage />} />
          <Route path="/house-rules" element={<HouseRulesPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      <Footer />
      <AuthModal isOpen={authOpen} onClose={closeAuth} />
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <VillasProvider>
        <BookingsProvider>
          <CurrencyProvider>
            <Layout />
          </CurrencyProvider>
        </BookingsProvider>
      </VillasProvider>
    </AuthProvider>
  );
}
