// What the host can check about how the deployed server runs (PLAN P6-3).
import express from "express";
import { requestAddressReport } from "../lib/requestAddress.js";
import { authenticate, requireRole } from "../services/auth.js";

const router = express.Router();

// How the server saw this request's address, for the TRUST_PROXY check on the
// host screen (src/components/ProxyCheck.jsx). Hosts only, and only their own
// request: no one else's address is ever shown.
router.get("/api/host/request-address", authenticate, requireRole("host", "admin"), (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(requestAddressReport(req));
});

export default router;
