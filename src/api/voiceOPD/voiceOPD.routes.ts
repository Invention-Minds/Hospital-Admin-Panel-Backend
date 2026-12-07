import { Router } from "express";
import { voiceAssessment } from "./voiceOPD.controller";
import { upload } from "../../config/multer"
import { authenticateToken } from "../../middleware/middleware";

const router = Router();

// Auth BEFORE multer so anonymous uploads are rejected before touching disk.
router.post("/voice-assessment", authenticateToken, upload.single("audio"), voiceAssessment);

export default router;
