// The host's revenue report (PLAN P7-2): month by month for a year at the
// villa, per villa and for all villas. The server computes every figure
// (lib/revenueReport.js); the host screen (src/components/RevenueReport.jsx)
// shows them and makes the CSV from them.
import express from "express";
import { getRevenueReportRows } from "../db.js";
import { todayInVillaTz } from "../lib/dates.js";
import { errorForLog } from "../lib/redact.js";
import { isReportYear, reportRange, revenueReport, REPORT_YEAR_MAX, REPORT_YEAR_MIN } from "../lib/revenueReport.js";
import { authenticate, requireRole } from "../services/auth.js";

const router = express.Router();

// ?year=2026; this year at the villa when left out. Hosts only: the figures
// are the business's own.
router.get("/api/host/revenue-report", authenticate, requireRole("host", "admin"), async (req, res) => {
  res.set("Cache-Control", "no-store");
  const { year: yearText } = req.query;
  const today = todayInVillaTz();
  let year = Number(today.slice(0, 4));
  if (yearText !== undefined) year = typeof yearText === "string" && /^\d{4}$/.test(yearText) ? Number(yearText) : NaN;
  if (!isReportYear(year)) {
    return res.status(400).json({ error: `year must be a year from ${REPORT_YEAR_MIN} to ${REPORT_YEAR_MAX}` });
  }
  try {
    const { from, to } = reportRange(year);
    res.json(revenueReport({ year, today, ...(await getRevenueReportRows(from, to)) }));
  } catch (error) {
    console.error("Failed to build the revenue report:", errorForLog(error));
    res.status(500).json({ error: "Failed to build the revenue report" });
  }
});

export default router;
