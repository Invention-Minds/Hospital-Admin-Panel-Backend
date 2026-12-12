// email.routes.ts
import { Router } from 'express';
import { sendEmail, sendEmailForApprover, sendHealthCheckupConfirmationEmail, sendMailtoLab, sendPackageMail, sendServiceEmail, conditionalEmail,
     verifyRecaptcha, verifyCaptcha,
     sendEmailOtp} from './email.controller';
import { authenticateToken } from '../../middleware/middleware';
import { optionalAuth } from '../../middleware/optional-auth';
import { requireFileTypes, DOCUMENT_TYPES } from '../../service/upload-safety';
import multer from 'multer';

const router = Router();

// Website lead emails stay public, but for an anonymous caller (no valid JWT)
// the handlers only mail the hospital's own inboxes (WEBSITE_ALLOWED_EMAILS) and
// rate-limit per IP. Staff (admin panel) keep full use via optionalAuth.
router.post('/send-email', optionalAuth, sendEmail);
router.post('/send-package-email', optionalAuth, sendPackageMail);
router.post('/send-website-email', optionalAuth, sendServiceEmail);
router.post('/send-pages-email', optionalAuth, conditionalEmail);

router.post('/verify', verifyRecaptcha);
router.post('/captcha/verify', verifyCaptcha);

// Chatbot doorstep request — the prescription must really be a PDF or image.
// Memory storage so the bytes can be checked; nothing is written to disk.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
router.post('/send-email-lab', optionalAuth, upload.single('file'), requireFileTypes(DOCUMENT_TYPES), sendMailtoLab);

// Mail patients / approvers with content and recipient from the body — staff only
// (admin panel). No website caller.
router.post('/send-email-service', authenticateToken, sendHealthCheckupConfirmationEmail);
router.post('/send-approver-email', authenticateToken, sendEmailForApprover);
router.post('/send-email-otp', authenticateToken, sendEmailOtp);


export default router;
