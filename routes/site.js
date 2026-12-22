// Settings for the whole site (PLAN P6-4): the contact email and the house
// rules. Anyone reads them (the footer and the policy pages show them); the
// host edits them in the host screen (src/components/SiteSettings.jsx).
import express from "express";
import { getSiteSettings, updateSiteSettings } from "../db.js";
import { siteSettingsSchema } from "../lib/validation.js";
import { authenticate, requireRole } from "../services/auth.js";
import { validInput } from "../services/requests.js";

const router = express.Router();

router.get("/api/site-settings", async (req, res) => {
  try {
    res.json(await getSiteSettings());
  } catch (error) {
    console.error("Failed to read the site settings:", error);
    res.status(500).json({ error: "Failed to read the site settings" });
  }
});

// { contactEmail, houseRules: [rule] } replaces both.
router.put("/api/site-settings", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, siteSettingsSchema, req.body);
  if (!input) return;
  try {
    res.json(await updateSiteSettings(input));
  } catch (error) {
    console.error("Failed to save the site settings:", error);
    res.status(500).json({ error: "Failed to save the site settings" });
  }
});

export default router;
