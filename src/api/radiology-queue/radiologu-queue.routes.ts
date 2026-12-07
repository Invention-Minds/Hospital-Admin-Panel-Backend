import { Router } from "express";
import {
  completeCheckIn,
  getLock,
  manualUnlock,
} from "../radiology-queue/radiology-queue.controller";

import { authenticateToken } from "../../middleware/middleware";

const router = Router();
router.use(authenticateToken);

router.post("/:id/checkin", completeCheckIn);
router.get("/system-lock/check-in", getLock);
router.post("/unlock-checkins", manualUnlock);

export default router;
