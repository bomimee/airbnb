// Villa reviews.
import express from "express";
import {
  createVillaReview,
  deleteVillaReview,
  getVillaReviews,
  hasCompletedBooking,
  updateVillaReview,
} from "../db.js";
import { errorForLog } from "../lib/redact.js";
import { reviewParamSchema, reviewSchema } from "../lib/validation.js";
import { authenticate } from "../services/auth.js";
import { validInput, villaIdParam } from "../services/requests.js";

const router = express.Router();
router.param("villaId", villaIdParam);

router.get("/api/properties/:villaId/reviews", async (req, res) => {
  try {
    const reviews = await getVillaReviews(req.params.villaId);
    res.json({ reviews });
  } catch (error) {
    console.error("Failed to fetch reviews:", errorForLog(error));
    res.status(500).json({ error: "Failed to fetch reviews" });
  }
});

router.post("/api/properties/:villaId/reviews", authenticate, async (req, res) => {
  const input = validInput(res, reviewSchema, req.body);
  if (!input) return;
  try {
    const stayed = await hasCompletedBooking(req.params.villaId, req.user.id);
    if (!stayed) {
      return res.status(403).json({ error: "Only guests who completed a stay can review" });
    }
    const review = await createVillaReview({
      villaId: req.params.villaId,
      guestId: req.user.id,
      guestName: req.user.name,
      rating: input.rating,
      comment: input.comment,
    });
    res.status(201).json({ review });
  } catch (error) {
    console.error("Failed to create review:", errorForLog(error));
    res.status(500).json({ error: "Failed to create review" });
  }
});

router.put("/api/reviews/:reviewId", authenticate, async (req, res) => {
  const params = validInput(res, reviewParamSchema, req.params);
  if (!params) return;
  const input = validInput(res, reviewSchema, req.body);
  if (!input) return;
  try {
    const review = await updateVillaReview(params.reviewId, req.user.id, input);
    if (!review) {
      return res.status(404).json({ error: "Review not found or not yours to edit" });
    }
    res.json({ review });
  } catch (error) {
    console.error("Failed to update review:", errorForLog(error));
    res.status(500).json({ error: "Failed to update review" });
  }
});

router.delete("/api/reviews/:reviewId", authenticate, async (req, res) => {
  const params = validInput(res, reviewParamSchema, req.params);
  if (!params) return;
  try {
    const review = await deleteVillaReview(params.reviewId, req.user.id);
    if (!review) {
      return res.status(404).json({ error: "Review not found or not yours to delete" });
    }
    res.json({ success: true });
  } catch (error) {
    console.error("Failed to delete review:", errorForLog(error));
    res.status(500).json({ error: "Failed to delete review" });
  }
});

export default router;
