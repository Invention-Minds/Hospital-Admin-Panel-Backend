import { Request, Response } from 'express';
import { loginUser, createUser, resetPassword, changePassword, loginDoctor, issueMobileRefreshToken, validateMobileRefreshToken } from './login.resolver';
import { UserRole, User } from '@prisma/client';
import prisma from '../../service/prisma-client';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import {
  CHANNEL_DISPLAY_PURPOSE, CHANNEL_DISPLAY_TTL, channelDisplayNumber,
  LoginStep, PASSWORD_MAX_AGE_DAYS, SecurityError, getMfaSetup, maskEmail, nextLoginStep, normalizeEmail,
  passwordPolicyError, readChallenge, sendEmailOtp, signChallenge, verifyEmailOtp, verifyMfaCode,
} from '../../service/account-security.service';
import loginRepository, { revokeAllMobileRefreshTokens } from './login.repository';
import { deleteUserById } from './login.resolver';
import { PrismaClient } from '@prisma/client';
import moment from 'moment-timezone';
import { isOpdStationNurse, isIpdScopedNurse } from '../_shared/nursing-roles';
import { auditLog, auditLogAs } from '../../service/app-audit';


const extractRoleFromUsername = (username: string): UserRole => {
  const parts = username.split('_');
  if (parts.length > 1) {
    const roleString = parts[1].split('@')[0];

    // Ensure the role is one of the valid enum values
    switch (roleString.toLowerCase()) {
      case 'admin':
        return UserRole.admin;
      case 'subadmin':
        return UserRole.sub_admin;
      case 'doctor':
        return UserRole.doctor;
      case 'superadmin':
        return UserRole.super_admin; // Added for completeness
      default:
        console.warn(`Unknown role: ${roleString}`); // Log unknown role
        return UserRole.unknown; // Return 'unknown' if role is unrecognized
    }
  }
  return UserRole.super_admin;  // Default to 'user' if no role is found
};
// Function to generate JWT token
const generateToken = (user: any) => {
  return jwt.sign({ id: user.id, username: user.username }, process.env.JWT_SECRET as string, {
    algorithm: 'HS256',
    expiresIn: process.env.JWT_EXPIRES_IN, // Token expires in 1 hour
  });
};

/**
 * Waiting-area TV logins get a display-only token: it carries a `purpose`, so
 * authenticateToken refuses it on every staff API, and only the channel
 * display routes accept it — for that one channel. A leaked TV password
 * shows the queue and nothing else. Long-lived so the TV isn't logged out
 * daily; resetting the channel's password ends it (iat < passwordChangedAt).
 */
const generateChannelDisplayToken = (user: { id: number; username: string }, channel: number) =>
  jwt.sign(
    { id: user.id, username: user.username, purpose: CHANNEL_DISPLAY_PURPOSE, channel },
    process.env.JWT_SECRET as string,
    { algorithm: 'HS256', expiresIn: CHANNEL_DISPLAY_TTL },
  );

export const userLogin = async (req: Request, res: Response) => {
  try {
    const { password, employeeId, phoneNumber, client } = req.body;
    let doctors;
    let user;
    let therapists;

    if (phoneNumber !== undefined && typeof phoneNumber !== 'string') {
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }
    if (phoneNumber) {
      const doctor = await prisma.doctor.findFirst({
        where: { phone_number: phoneNumber },  // Check if phone number exists
        select: { userId: true },           // Get only userId
      });
      const therapist = await prisma.therapist.findFirst({
        where: { phoneNumber: phoneNumber.slice(2) },
        select: { userId: true, id: true },
      });


      if (doctor && doctor.userId) {
        // doctors = await prisma.user.findUnique({
        //   where: { id: doctor.userId }, // Fetch the corresponding user
        // });
        user = await loginDoctor(password, doctor.userId)
      }else if (therapist && therapist.userId) {
        console.log("therapist found", therapist);
        user = await loginDoctor(password, therapist.userId); // reuse loginDoctor
        therapists = therapist;
      } else {
        // Unknown number: still run a password check so the response time
        // doesn't reveal which numbers are registered.
        user = await loginDoctor(password, -1);
      }

    }

    if (employeeId) {
      console.log("Logging in with employeeId");
      user = await loginUser(password, employeeId);
    }


    if (user && (user as any).inactive) {
      res.status(403).json({ error: 'Your account is inactive. Please contact the administrator.' });
      return;
    }

    if (user) {
      // Security steps (authenticator, email, expired password) must be
      // cleared before a session token is issued.
      const account = await prisma.user.findUnique({ where: { id: user.id } });
      const step = account ? nextLoginStep(account, false) : null;
      if (account && step) {
        // Same challenge for web and app; the app then completes the steps on
        // its own /login/mobile/challenge/* routes, which issue a mobile session.
        res.status(200).json({ challenge: await buildChallenge(account, false, step) });
        return;
      }
      await completeLogin(res, user, client, therapists?.id, req, phoneNumber ? 'phone' : 'employee-id');
    } else {
      // Failed login for the activity log — the identifier tried, never the password.
      void auditLogAs(req, { id: null, username: null }, {
        module: 'auth', action: 'LOGIN_FAILED',
        payload: employeeId ? { employeeId: String(employeeId).slice(0, 40) } : { phoneLast4: String(phoneNumber ?? '').slice(-4) },
      });
      res.status(401).json({ error: 'Invalid username or password' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

/** Challenge response sent to the client for the next pending security step. */
async function buildChallenge(user: User, mfaPassed: boolean, step: LoginStep) {
  return {
    token: signChallenge(user.id, mfaPassed),
    step,
    mfaSetup: step === 'mfa_setup' ? await getMfaSetup(user) : undefined,
    // Address an admin entered on the account, offered as the default to verify.
    pendingEmail: step === 'email' ? user.email ?? undefined : undefined,
    passwordMaxAgeDays: PASSWORD_MAX_AGE_DAYS,
    passwordNeverSet: step === 'password' ? !user.passwordChangedAt : undefined,
  };
}

/** After a step succeeds: either the next challenge or the full login response. */
async function advanceChallenge(res: Response, userId: number, mfaPassed: boolean, req: Request, client?: 'mobile') {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    res.status(401).json({ error: 'Invalid login session.' });
    return;
  }
  const step = nextLoginStep(user, mfaPassed);
  if (step) {
    res.status(200).json({ challenge: await buildChallenge(user, mfaPassed, step) });
    return;
  }
  const therapist = await prisma.therapist.findFirst({ where: { userId: user.id }, select: { id: true } });
  await completeLogin(res, user, client, therapist?.id, req, 'security-steps');
}

function sendSecurityError(res: Response, error: unknown, label: string) {
  if (error instanceof SecurityError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error(`[login] ${label} failed:`, error);
  res.status(500).json({ error: 'Internal server error' });
}

/** Loads the challenge and ensures the caller is on the expected step. */
async function challengeAt(token: unknown, allowed: LoginStep[]) {
  const { user, mfaPassed } = await readChallenge(token);
  const step = nextLoginStep(user, mfaPassed);
  if (!step || !allowed.includes(step)) throw new SecurityError(409, 'This step is not pending. Please sign in again.');
  return { user, mfaPassed };
}

const mfaStep = (client?: 'mobile') => async (req: Request, res: Response) => {
  try {
    const { user } = await challengeAt(req.body?.challengeToken, ['mfa', 'mfa_setup']);
    await verifyMfaCode(user, req.body?.code);
    await advanceChallenge(res, user.id, true, req, client);
  } catch (error) {
    sendSecurityError(res, error, 'challengeMfa');
  }
};
export const challengeMfa = mfaStep();
export const mobileChallengeMfa = mfaStep('mobile');

export const challengeEmailSend = async (req: Request, res: Response) => {
  try {
    const { user } = await challengeAt(req.body?.challengeToken, ['email']);
    const email = normalizeEmail(req.body?.email);
    if (!email) throw new SecurityError(400, 'Please enter a valid email address.');
    const taken = await prisma.user.findFirst({ where: { email, NOT: { id: user.id } }, select: { id: true } });
    if (taken) throw new SecurityError(409, 'This email is already linked to another account.');
    const { expiresAt } = await sendEmailOtp(user.id, 'verify_email', email);
    res.status(200).json({ sentTo: maskEmail(email), expiresAt });
  } catch (error) {
    sendSecurityError(res, error, 'challengeEmailSend');
  }
};

const emailVerifyStep = (client?: 'mobile') => async (req: Request, res: Response) => {
  try {
    const { user, mfaPassed } = await challengeAt(req.body?.challengeToken, ['email']);
    const email = await verifyEmailOtp(user.id, 'verify_email', req.body?.otp);
    const taken = await prisma.user.findFirst({ where: { email, NOT: { id: user.id } }, select: { id: true } });
    if (taken) throw new SecurityError(409, 'This email is already linked to another account.');
    await prisma.user.update({ where: { id: user.id }, data: { email, emailVerifiedAt: new Date() } });
    await advanceChallenge(res, user.id, mfaPassed, req, client);
  } catch (error) {
    sendSecurityError(res, error, 'challengeEmailVerify');
  }
};
export const challengeEmailVerify = emailVerifyStep();
export const mobileChallengeEmailVerify = emailVerifyStep('mobile');

const passwordStep = (client?: 'mobile') => async (req: Request, res: Response) => {
  try {
    const { user, mfaPassed } = await challengeAt(req.body?.challengeToken, ['password']);
    const newPassword = req.body?.newPassword;
    const policyError = passwordPolicyError(newPassword);
    if (policyError) throw new SecurityError(400, policyError);
    if (bcrypt.compareSync(newPassword, user.password)) {
      throw new SecurityError(400, 'Your new password must be different from the current one.');
    }
    await loginRepository.updatePasswordByUserId(user.id, bcrypt.hashSync(newPassword, 10), user.username, new Date());
    await advanceChallenge(res, user.id, mfaPassed, req, client);
  } catch (error) {
    sendSecurityError(res, error, 'challengePassword');
  }
};
export const challengePassword = passwordStep();
export const mobileChallengePassword = passwordStep('mobile');

/**
 * super_admin: clear a user's Google Authenticator (lost phone, app
 * uninstalled without backup). They scan a new QR code at next sign-in.
 */
export const resetUserMfa = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = parseInt(req.params.userId);
    if (isNaN(userId)) {
      res.status(400).json({ error: 'Invalid user ID' });
      return;
    }
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, employeeId: true, role: true, totpSecret: true },
    });
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (!user.totpSecret) {
      res.status(409).json({ error: 'This user has not set up Google Authenticator yet.' });
      return;
    }
    await prisma.user.update({ where: { id: userId }, data: { totpSecret: null, totpEnabledAt: null } });
    await auditLog(req, {
      module: 'security',
      action: 'RESET_MFA',
      entityType: 'User',
      entityId: userId,
      payload: { username: user.username, employeeId: user.employeeId, role: user.role },
      notes: 'Google Authenticator reset by super_admin',
    });
    res.status(200).json({ id: userId, mfaEnabled: false });
  } catch (error) {
    console.error('Error resetting user MFA:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/** Issues the session token and sends the standard login response. */
async function completeLogin(
  res: Response,
  user: Pick<User, 'id' | 'username' | 'role' | 'isReceptionist' | 'employeeId' | 'subAdminType' | 'adminType'> & { department?: string | null },
  client: string | undefined,
  therapistId: number | undefined,
  req: Request,
  method: string,
) {
      const role = user.role;
      const displayChannel = channelDisplayNumber(user);
      const token = displayChannel !== null
        ? generateChannelDisplayToken(user, displayChannel)
        : generateToken(user); // Generate JWT token
      // Activity log — every session issued, with IP / device (no token stored).
      void auditLogAs(req, { id: user.id, username: user.username, role: user.role }, {
        module: 'auth', action: 'LOGIN', entityType: 'User', entityId: user.id,
        payload: { method, client: client ?? 'web', ...(displayChannel !== null && { channelDisplay: displayChannel }) },
      });
      const usEasternTime = moment.tz("America/New_York");

      // Convert US Eastern Time to Indian Standard Time (IST)
      const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

      // Store the date and time in two separate variables
      const indianDate = indianTime.format('YYYY-MM-DD');
      const indianTimeOnly = indianTime.format('HH:mm:ss');

      // Print the converted date and time
      console.log("Indian Date:", indianDate);
      console.log("Indian Time:", indianTimeOnly);
      // const tokenGeneratedAt = new Date();
      // console.log("tokenGeneratedAt", tokenGeneratedAt);
      const generatedDate = indianDate; // "YYYY-MM-DD"
      const generatedTime = indianTimeOnly; // "HH:mm:ss"

      await prisma.user.update({
        where: {
          id: user.id,
        },
        data: {
          loggedInDate: generatedDate,
          loggedInTime: generatedTime,
        },
      });
      // Never log the token itself — it is a live credential until it expires.
      // Create an active token
      try {
        await prisma.activeToken.create({
          data: {
            userId: user.id,
            token: token,
            loggedInAt: generatedDate,
            lastActive: generatedTime,
            isActive: true,
          },
        });
        console.log("Token created successfully:", generatedDate, generatedTime);
      } catch (createTokenError) {
        console.error('Error creating active token:', createTokenError);
        throw createTokenError; // Rethrow to handle in the main catch block
      }
      console.log("tokenGeneratedAt", generatedDate, generatedTime);

      // Mobile clients get a long-lived refresh token so a 1-hour access token
      // doesn't log them out mid-shift. Web logins are unaffected (no `client`).
      let refreshToken: string | undefined;
      // Never for a TV: a refresh would mint a full staff token.
      if (client === 'mobile' && displayChannel === null) {
        refreshToken = await issueMobileRefreshToken(user.id);
      }

      let departmentName: string | null = null;
      if (user.role === 'doctor') {
        const doc = await prisma.doctor.findFirst({ where: { userId: user.id }, select: { departmentName: true } });
        departmentName = doc?.departmentName ?? null;
      }

      // NS — sidebar capability flags: OPD-station nurses see the OPD
      // appointments view; IPD/ward-scoped nurses see the clinical menus.
      const [isOpdNurse, isIpdNurse] = await Promise.all([
        isOpdStationNurse(user.id),
        isIpdScopedNurse(user.id),
      ]);

      res.status(200).json({ token, refreshToken, generatedDate, generatedTime, user: { userId: user.id, username: user.username, role, isReceptionist: user.isReceptionist, employeeId: user.employeeId, subAdminType: user.subAdminType, adminType: user.adminType, department: user.department ?? null, therapistId, departmentName, isOpdNurse, isIpdNurse } }); // Send token and user data
}

// Exchanges a valid mobile refresh token for a fresh access token.
export const mobileRefresh = async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      res.status(400).json({ error: 'Refresh token is required' });
      return;
    }

    if (typeof refreshToken !== 'string') {
      res.status(400).json({ error: 'Refresh token is required' });
      return;
    }

    const user = await validateMobileRefreshToken(refreshToken);
    if (!user) {
      res.status(401).json({ error: 'Invalid or expired refresh token' });
      return;
    }
    // A deactivated account must not keep minting access tokens for the
    // remaining life of its refresh token.
    // Nor may a TV channel account turn a refresh token into a staff token.
    if (user.isActive === false || channelDisplayNumber(user) !== null) {
      await revokeAllMobileRefreshTokens(user.id);
      res.status(401).json({ error: 'Invalid or expired refresh token' });
      return;
    }

    const accessToken = generateToken(user);
    res.status(200).json({ accessToken });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

// Signs this phone out: its refresh token stops working immediately.
export const mobileLogout = async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body ?? {};
    if (typeof refreshToken === 'string' && refreshToken) {
      await loginRepository.revokeMobileRefreshToken(refreshToken);
    }
    res.status(204).end();
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * A user record safe to send to the browser: never the password hash or the
 * (encrypted) authenticator secret — only whether a secret is set, which the
 * settings screen needs to show "Setup pending" and the reset button.
 */
function publicUser<T extends { password?: unknown; totpSecret?: unknown }>(u: T) {
  const { password: _password, totpSecret, ...rest } = u;
  return { ...rest, mfaSecretSet: !!totpSecret };
}

export const getAllUsers = async (req: Request, res: Response) => {
  try {
    const users = await loginRepository.getAllUsers();
    res.status(200).json(users.map(publicUser));
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
}

export const toggleUserActive = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = parseInt(req.params.userId);
    if (isNaN(userId)) {
      res.status(400).json({ error: 'Invalid user ID' });
      return;
    }
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { isActive: !user.isActive },
    });
    // Deactivation ends phone sessions now (web/access tokens are refused by
    // authenticateToken's isActive check on the next request).
    if (!updated.isActive) await revokeAllMobileRefreshTokens(userId);
    res.status(200).json({ id: updated.id, isActive: updated.isActive });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};


const INVALID_DEPARTMENT = Symbol('invalid-department');

/** null/'' → no department; otherwise must match a Department.name. */
async function resolveDepartment(raw: unknown): Promise<string | null | typeof INVALID_DEPARTMENT> {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return INVALID_DEPARTMENT;
  const dept = await prisma.department.findUnique({ where: { name: raw.trim() }, select: { name: true } });
  return dept ? dept.name : INVALID_DEPARTMENT;
}

/** Sets or clears the department a user manages (scopes their incident view). */
export const setUserDepartment = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = parseInt(req.params.userId);
    if (isNaN(userId)) {
      res.status(400).json({ error: 'Invalid user ID' });
      return;
    }
    const department = await resolveDepartment(req.body?.department);
    if (department === INVALID_DEPARTMENT) {
      res.status(400).json({ error: 'department must be an existing department name' });
      return;
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { department },
      select: { id: true, department: true },
    });
    res.status(200).json(updated);
  } catch (error) {
    console.error('Error setting user department:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

export const userRegister = async (req: Request, res: Response): Promise<void> => {
  try {
    const { username, password, isReceptionist, employeeId, role, subAdminType, adminType } = req.body;
    // Attribution from the token, not the body.
    const createdBy = req.user?.username ?? 'system';
    const pwPolicy = passwordPolicyError(password);
    if (pwPolicy) { res.status(400).json({ error: pwPolicy }); return; }
    // const { username, password, isReceptionist, role } = req.body;
    // const { username, password } = req.body;
    // const role = extractRoleFromUsername(username); 
    const existingUser = await prisma.user.findFirst({
      where: { username, role },
    });

    if (existingUser) {
      res.status(400).json({
        error: `The username "${username}" is already taken for the role "${role}".`,
      });
      return; // Ensure the function stops execution after sending a response
    }

    const department = await resolveDepartment(req.body.department);
    if (department === INVALID_DEPARTMENT) {
      res.status(400).json({ error: 'department must be an existing department name' });
      return;
    }

    // Verified by the user at first login before it can receive download OTPs.
    const email = normalizeEmail(req.body.email);
    if (!email) {
      res.status(400).json({ error: 'A valid email is required' });
      return;
    }
    if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
      res.status(409).json({ error: 'This email is already linked to another account.' });
      return;
    }

    let newUser = await createUser(username, password, role, isReceptionist, employeeId, subAdminType, adminType,createdBy);
    newUser = await prisma.user.update({ where: { id: newUser.id }, data: { email, ...(department && { department }) } });
    // Never send the password hash / authenticator secret back.
    res.status(201).json(publicUser(newUser));
  } catch (error) {
    console.error('Error during user registration:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};



// export const userRegister = async (req: Request, res: Response): Promise<void> => {
//   try {
//     const { username, password, isReceptionist } = req.body;
//     const role = extractRoleFromUsername(username);
//     const existingUser = await prisma.user.findFirst({
//       where: { username, role },
//     });

//     if (existingUser) {
//         return res.status(400).json({
//         error: `The username "${username}" is already taken for the role "${role}".`,
//       });

//     }
//     const newUser = await createUser(username, password, role,isReceptionist);
//     res.status(201).json(newUser);
//   } catch (error) {
//     console.error('Error during user registration:', error);
//     res.status(500).json({ error: 'Internal server error' });
//   }
// };



/** The signed-in caller (id, username, role), or null if the token's user is gone / inactive. */
async function callerOf(req: Request): Promise<{ id: number; username: string; role: string } | null> {
  const id = req.user?.id;
  if (typeof id !== 'number') return null;
  const u = await prisma.user.findUnique({ where: { id }, select: { id: true, username: true, role: true, isActive: true } });
  return u && u.isActive ? { id: u.id, username: u.username, role: String(u.role) } : null;
}
const isUserAdmin = (role: string) => role === 'admin' || role === 'super_admin';

/**
 * Another user's account may be managed by admins / super_admin; only a
 * super_admin may manage a super_admin. Everyone may act on their own account.
 */
function mayManage(caller: { id: number; role: string }, target: { id: number; role: unknown }): boolean {
  if (caller.id === target.id) return true;
  if (!isUserAdmin(caller.role)) return false;
  return String(target.role) !== 'super_admin' || caller.role === 'super_admin';
}

export const userResetPassword = async (req: Request, res: Response) => {
  try {
    const caller = await callerOf(req);
    if (!caller) { res.status(401).json({ error: 'Unauthorized' }); return; }
    const { employeeId, newPassword } = req.body ?? {};
    if (typeof employeeId !== 'string' || !employeeId.trim()) {
      res.status(400).json({ error: 'employeeId is required' });
      return;
    }
    // Same policy as everywhere else (was 6 characters, no letter/number rule).
    const policy = passwordPolicyError(newPassword);
    if (policy) { res.status(400).json({ error: policy }); return; }
    const target = await loginRepository.findUserByEmployeeId(employeeId);
    if (!target) { res.status(404).json({ error: 'User not found' }); return; }
    // Your own password is changed with the current one (change-password /
    // account), never reset here — else a stolen session could lock the owner out.
    if (target.id === caller.id) {
      res.status(403).json({ error: 'Use Change password (it asks for your current password).' });
      return;
    }
    // Was enforced only in the browser — any signed-in user could reset anyone's password.
    if (!mayManage(caller, target)) {
      await auditLog(req, { module: 'auth', action: 'PASSWORD_RESET_DENIED', entityType: 'User', entityId: target.id, payload: {} });
      res.status(403).json({ error: 'You can only reset your own password' });
      return;
    }
    // updatedBy comes from the token, not the request body.
    await resetPassword(employeeId, newPassword, caller.username);
    // A reset password must also end the phone sessions opened with the old one.
    await revokeAllMobileRefreshTokens(target.id);
    await auditLog(req, { module: 'auth', action: 'PASSWORD_RESET', entityType: 'User', entityId: target.id, payload: { self: caller.id === target.id } });
    res.status(200).json({ message: 'Password reset successful' });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

export const userChangePassword = async (req: Request, res: Response) => {
  try {
    const caller = await callerOf(req);
    if (!caller) { res.status(401).json({ error: 'Unauthorized' }); return; }
    const { oldPassword, newPassword } = req.body ?? {};
    if (typeof oldPassword !== 'string') {
      res.status(400).json({ error: 'oldPassword is required' });
      return;
    }
    const policy = passwordPolicyError(newPassword);
    if (policy) { res.status(400).json({ error: policy }); return; }
    if (oldPassword === newPassword) {
      res.status(400).json({ error: 'Your new password must be different from the current one.' });
      return;
    }
    // Always the caller's own account (a userId in the body is ignored).
    const updated = await changePassword(caller.id, oldPassword, newPassword, caller.username);
    if (!updated) { res.status(400).json({ error: 'Current password is incorrect' }); return; }
    // The change ends sessions opened before it (authenticateToken compares
    // iat with passwordChangedAt) and every phone's refresh token. Hand back a
    // fresh token so the browser that made the change stays signed in.
    await revokeAllMobileRefreshTokens(caller.id, req.body?.refreshToken);
    await auditLog(req, { module: 'auth', action: 'PASSWORD_CHANGE', entityType: 'User', entityId: caller.id, payload: {} });
    res.status(200).json({ message: 'Password change successful', token: generateToken(caller) });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};
export const getUserDetails = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = parseInt(req.query.userId as string);  // Assuming user ID is stored in the request after authentication

    if (isNaN(userId)) {
      res.status(400).json({ error: 'Bad Request: Invalid User ID' });
      return;
    }
    const caller = await callerOf(req);
    if (!caller) { res.status(401).json({ error: 'Unauthorized' }); return; }

    const user = await loginRepository.findUserById(userId);

    // Own profile, or an admin / super_admin looking someone up. Same 404 for
    // "not yours" and "doesn't exist" so ids can't be probed.
    if (user && (caller.id === user.id || isUserAdmin(caller.role))) {
      const role = extractRoleFromUsername(user.username); // Extract role from username if needed
      res.status(200).json({ userId: user.id, username: user.username, role, user: publicUser(user) }); // Include userId in the response
    }
    else {
      res.status(404).json({ error: 'User not found' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};
export const deleteUserByUsername = async (req: Request, res: Response): Promise<void> => {
  const userId = req.user?.id;  // Assuming user ID is stored in the request after authentication

  if (typeof userId !== 'number') {
    res.status(401).json({ error: 'Unauthorized: User ID not found' });
    return; // Ensure to return after sending a response
  }
  const { username } = req.params;

  try {
    const user = await loginRepository.findUserByUsername(username);

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const caller = await callerOf(req);
    if (!caller) { res.status(401).json({ error: 'Unauthorized' }); return; }
    if (user.id === caller.id) {
      res.status(400).json({ error: 'You cannot delete your own account.' });
      return;
    }
    if (!mayManage(caller, user)) {
      res.status(403).json({ error: 'Only a super admin can delete this account.' });
      return;
    }

    // Was deleteUserByUsername(userId) — the CALLER's id — so the admin
    // deleted their own account instead of the one they picked.
    await loginRepository.deleteUserByUsername(user.id);
    await auditLog(req, { module: 'auth', action: 'USER_DELETE', entityType: 'User', entityId: user.id, payload: { username: user.username } });
    res.status(200).json({ message: `User with username ${username} has been deleted successfully.` });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};
// Get all users with login status

