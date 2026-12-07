import express from 'express';
import multer from 'multer';
import { uploadImage, deleteOldFiles } from './upload.controller';

const router = express.Router();
// 10 MB cap — memoryStorage with no limit let anyone exhaust server memory.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

// Route to handle image upload. Public: used by the Rashtrotthana website chatbot.
router.post('/upload', upload.single('image'), uploadImage);

// Daily: remove website uploads older than UPLOAD_RETENTION_DAYS (default 60)
// from PDF_STORAGE_DIR/uploads only.
setInterval(deleteOldFiles, 24 * 60 * 60 * 1000);

export default router;
