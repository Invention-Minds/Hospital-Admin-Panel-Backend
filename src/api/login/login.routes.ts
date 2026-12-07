import { Router } from 'express';
import { userLogin, userRegister, userResetPassword, userChangePassword, getUserDetails, deleteUserByUsername, getAllUsers, toggleUserActive, mobileRefresh, mobileLogout, setUserDepartment, resetUserMfa, challengeMfa, challengeEmailSend, challengeEmailVerify, challengePassword, mobileChallengeMfa, mobileChallengeEmailVerify, mobileChallengePassword } from './login.controller';
import { authenticateToken } from '../../middleware/middleware';
import { requireRole } from '../../middleware/require-role';
import { rateLimit } from '../../middleware/rate-limit';
const router = Router();

// Brute-force / credential-stuffing protection: block after repeated failed
// logins per IP+account AND per account (any IP). Any 4xx/5xx counts; only a
// successful login clears it (see middleware/rate-limit.ts).
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 8, mode: 'failures' });

// User management is admin-only (super_admin always allowed by requireRole).
// Sub-admins (nurses, front desk, …) have no user-management tabs in Settings.
const adminOnly = requireRole({ roles: ['admin'] });

router.post('/login', loginLimiter, userLogin);
// Post-password security steps; each takes the challengeToken from /login.
const challengeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, mode: 'failures' });
router.post('/challenge/mfa', challengeLimiter, challengeMfa);
router.post('/challenge/email/send', challengeLimiter, challengeEmailSend);
router.post('/challenge/email/verify', challengeLimiter, challengeEmailVerify);
router.post('/challenge/password', challengeLimiter, challengePassword);
// Refresh tokens are 384-bit random; the limiter just caps failed attempts per IP.
const refreshLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, mode: 'failures' });
router.post('/mobile/refresh', refreshLimiter, mobileRefresh);
router.post('/mobile/logout', mobileLogout);
// App versions of the security steps: same checks, but the final step issues a mobile session (refresh token).
router.post('/mobile/challenge/mfa', challengeLimiter, mobileChallengeMfa);
router.post('/mobile/challenge/email/send', challengeLimiter, challengeEmailSend);
router.post('/mobile/challenge/email/verify', challengeLimiter, mobileChallengeEmailVerify);
router.post('/mobile/challenge/password', challengeLimiter, mobileChallengePassword);
router.post('/register', authenticateToken, adminOnly, userRegister);
router.post('/reset-password',authenticateToken, userResetPassword);
router.post('/change-password', authenticateToken,userChangePassword);
router.get('/user-details', authenticateToken, getUserDetails); // Protected route
router.get('/get-all-users', authenticateToken, adminOnly, getAllUsers); // Protected route

router.delete('/delete-user/:username', authenticateToken, adminOnly, deleteUserByUsername);
router.patch('/toggle-active/:userId', authenticateToken, adminOnly, toggleUserActive);
router.patch('/user-department/:userId', authenticateToken, adminOnly, setUserDepartment);
// Authenticator reset bypasses a sign-in factor, so super_admin only (no roles listed).
router.post('/reset-mfa/:userId', authenticateToken, requireRole({}), resetUserMfa);

export default router;

