import express from "express";
import multer from "multer";
import {
  registerMlcCase,
  getMlcCase,
  recordExamination,
  recordSampleCollection,
  submitReport,
  getPendingReports,
  getMlcCaseList,
  getMyMlcCases,
  getMlcCaseByNumber,
  getMlcCaseByEmergency,
  getMlcCasesByDate,
  updateMlcCase,
  uploadMlcPhotos,
  uploadExaminerSignature,
  uploadSubmissionProof,
  getMlcStats,
  closeMlcCase,
  getMlcCaseHistory,
  downloadMlcDocumentation,
  generateMlcReportPdf,
  listInjuries,
  addInjury,
  deleteInjury,
} from "./mlc.controller";
import { authenticateToken } from "../../middleware/middleware";
import { requireClinicalActor } from "../../middleware/audit-guard";
import { requireDownloadGrant } from "../../middleware/require-download-grant";
import { requireFileTypes, DOCUMENT_TYPES } from "../../service/upload-safety";

const router = express.Router();
// 15 MB per file, images/PDF only (checked by bytes in requireFileTypes).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 10 } });

// Specific paths BEFORE /:id
router.get("/by-number", authenticateToken, getMlcCaseByNumber);
router.get("/by-emergency", authenticateToken, getMlcCaseByEmergency);
router.get("/by-date", authenticateToken, getMlcCasesByDate);
router.get("/stats", authenticateToken, getMlcStats);
router.get("/pending-reports", authenticateToken, getPendingReports);
router.get("/mine", authenticateToken, getMyMlcCases);

// Register new MLC case (clinical write; NABH MRD.1 guard)
router.post("/register", authenticateToken, requireClinicalActor, registerMlcCase);

// List all
router.get("/", authenticateToken, getMlcCaseList);

// Single case operations
router.get("/:id", authenticateToken, getMlcCase);
router.put("/:id", authenticateToken, requireClinicalActor, updateMlcCase);
router.put("/:id/examination", authenticateToken, requireClinicalActor, recordExamination);
router.put("/:id/samples", authenticateToken, requireClinicalActor, recordSampleCollection);
router.put("/:id/report", authenticateToken, requireClinicalActor, submitReport);
router.put("/:id/close", authenticateToken, requireClinicalActor, closeMlcCase);

// File uploads (multipart/form-data) — also clinical writes.
router.post(
  "/:id/upload-photos",
  authenticateToken,
  requireClinicalActor,
  upload.array("files"),
  requireFileTypes(DOCUMENT_TYPES),
  uploadMlcPhotos
);
router.post(
  "/:id/upload-signature",
  authenticateToken,
  requireClinicalActor,
  upload.single("file"),
  requireFileTypes(DOCUMENT_TYPES),
  uploadExaminerSignature
);
router.post(
  "/:id/upload-submission-proof",
  authenticateToken,
  requireClinicalActor,
  upload.single("file"),
  requireFileTypes(DOCUMENT_TYPES),
  uploadSubmissionProof
);

// NABH MRD.2 — per-injury detail (reads open to authenticated; writes gated by clinical actor)
router.get("/:id/injuries", authenticateToken, listInjuries);
router.post("/:id/injuries", authenticateToken, requireClinicalActor, addInjury);
router.delete(
  "/:id/injuries/:injuryId",
  authenticateToken,
  requireClinicalActor,
  deleteInjury
);

// Reports & history
router.get("/:id/history", authenticateToken, getMlcCaseHistory);
router.get("/:id/download", authenticateToken, requireDownloadGrant, downloadMlcDocumentation);
router.get("/:id/report-pdf", authenticateToken, requireDownloadGrant, generateMlcReportPdf);

export default router;
