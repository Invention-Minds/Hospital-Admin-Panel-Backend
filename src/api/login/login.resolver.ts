import { UserRole } from '@prisma/client';
import prisma from '../../service/prisma-client';
import loginRepository from './login.repository';
import bcrypt from 'bcrypt';
import crypto from 'crypto';

import { PrismaClient } from '@prisma/client';

// Days a mobile refresh token stays valid (covers a multi-day on/off shift
// pattern). Override with MOBILE_REFRESH_EXPIRES_DAYS in the environment.
const MOBILE_REFRESH_EXPIRES_DAYS = Number(process.env.MOBILE_REFRESH_EXPIRES_DAYS) || 30;

/** Issues and persists an opaque mobile refresh token for a user. */
export const issueMobileRefreshToken = async (userId: number): Promise<string> => {
  const token = crypto.randomBytes(48).toString('hex');
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + MOBILE_REFRESH_EXPIRES_DAYS);
  await loginRepository.createMobileRefreshToken(userId, token, expiresAt);
  return token;
};

/** Returns the associated user if the refresh token is valid, else null. */
export const validateMobileRefreshToken = async (token: string) => {
  const record = await loginRepository.findValidMobileRefreshToken(token);
  return record?.user ?? null;
};

// Compared against when the account doesn't exist, so a wrong ID takes as long
// as a wrong password (response time no longer reveals which IDs exist).
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

/**
 * Password check that never throws on bad input and costs the same whether or
 * not the account exists. Account status is only revealed AFTER a correct
 * password (it used to say "inactive" for any password, confirming the ID).
 */
const passwordMatches = (password: unknown, hash: string | null | undefined): boolean => {
  if (typeof password !== 'string' || !password) {
    bcrypt.compareSync('x', DUMMY_HASH);
    return false;
  }
  return bcrypt.compareSync(password, hash || DUMMY_HASH) && !!hash;
};

export const loginUser = async (password: string, employeeId: string) => {
  if (typeof employeeId !== 'string' || !employeeId.trim()) { passwordMatches(password, null); return null; }
  const user = await loginRepository.findUserByEmployeeId(employeeId)
  if (!user) { passwordMatches(password, null); return null; }
  if (!passwordMatches(password, user.password)) return null;
  if (user.isActive === false) return { inactive: true } as any;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    isReceptionist: user.isReceptionist,
    employeeId: user.employeeId,
    subAdminType: user.subAdminType,
    adminType: user.adminType
  };
};
export const loginDoctor = async (password: string, userId: number) => {
  const user = await loginRepository.findUserById(userId)
  if (!user) { passwordMatches(password, null); return null; }
  if (!passwordMatches(password, user.password)) return null;
  if (user.isActive === false) return { inactive: true } as any;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    isReceptionist: user.isReceptionist,
    employeeId: user.employeeId,
    subAdminType: user.subAdminType,
    adminType: user.adminType,
  };
};

export const createUser = async (username: string, password: string, role: UserRole, isReceptionist: boolean, employeeId: string, subAdminType: string, adminType:string, createdBy: string) => {
  const hashedPassword = bcrypt.hashSync(password, 10);
  return loginRepository.createUser(username, hashedPassword, role, isReceptionist, employeeId, subAdminType, adminType,createdBy);  // Pass role here
};
// export const createUser = async (username: string, password: string, role: UserRole, isReceptionist: boolean) => {
//   const hashedPassword = bcrypt.hashSync(password, 10);
//   return loginRepository.createUser(username, hashedPassword, role, isReceptionist);  // Pass role here
// };

export const resetPassword = async (employeeId: string, newPassword: string,updatedBy:string) => {
  const hashedPassword = bcrypt.hashSync(newPassword, 10);
  const user = await loginRepository.findUserByEmployeeId(employeeId);
  const userId = user!.id;
  return await loginRepository.updatePasswordByUserId(userId, hashedPassword, updatedBy, null);
};

export const changePassword = async (userId: number, oldPassword: string, newPassword: string, updatedBy:string) => {
  const user = await loginRepository.findUserById(userId);
  if (user && bcrypt.compareSync(oldPassword, user.password)) {
    const hashedPassword = bcrypt.hashSync(newPassword, 10);
    return loginRepository.updatePasswordByUserId(userId, hashedPassword, updatedBy, new Date());
  }
  return null;
};
export const deleteUserById = async (id: number): Promise<void> => {
  try {
    await prisma.user.delete({
      where: { id },  // Delete user by ID
    });
  } catch (error) {
    throw new Error('Failed to delete user');
  }
};