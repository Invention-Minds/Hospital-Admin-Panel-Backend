import { UserRole } from '@prisma/client';
import prisma from '../../service/prisma-client';
import bcrypt from 'bcrypt';
import crypto from 'crypto';

/** SHA-256 hex of a mobile refresh token — the form stored in the DB. */
export const hashRefreshToken = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex');

/** Hashed form plus the raw form (legacy rows stored before hashing). */
export const refreshTokenForms = (token: string): string[] => [hashRefreshToken(token), token];

/** Revoke every live refresh token of a user (deactivation, admin reset, password change). */
export async function revokeAllMobileRefreshTokens(userId: number, keepToken?: unknown): Promise<void> {
  await prisma.mobileRefreshToken.updateMany({
    where: {
      userId,
      revoked: false,
      ...(typeof keepToken === 'string' && keepToken ? { NOT: { token: { in: refreshTokenForms(keepToken) } } } : {}),
    },
    data: { revoked: true },
  });
}

class AppointmentRepository {
  async findUserByUsername(username: string) {
    return prisma.user.findFirst({
      where: { username },
    });
  }

  async findUserById(userId: number) {
    return prisma.user.findUnique({
      where: { id: userId },
    });
  }

  async findUserByEmployeeId(employeeId: string){
    return prisma.user.findUnique({
      where: { employeeId: employeeId}
    })
  }

  async createUser(username: string, password: string, role: UserRole, isReceptionist: boolean, employeeId: string, adminType: string, subAdminType: string, createdBy:string) {
    return prisma.user.create({
      data: {
        username,
        password,
        role,
        isReceptionist,
        employeeId,
        adminType,
        subAdminType,
        createdBy
      },
    });
  }
  // async createUser(username: string, password: string, role: UserRole, isReceptionist: boolean) {
  //   return prisma.user.create({
  //     data: {
  //       username,
  //       password,
  //       role,
  //       isReceptionist
  //     },
  //   });
  // }
  async getAllUsers() {
    return prisma.user.findMany();
  }
  async findUserByNameAndPassword(name: string, password: string) {
    // Find all users with the given name prefix
    const users = await prisma.user.findMany({
      where: {
        username: {
          startsWith: name + '_', // Match usernames starting with the given name and followed by a role
        },
      },
    });
  
    // Loop through each user and verify the password
    for (const user of users) {
      if (bcrypt.compareSync(password, user.password)) {
        return user; // Return the user if the password matches
      }
    }
  
    // If no match is found, return null
    return null;
  }
  

  // async updatePasswordByUsername(username: string, newPassword: string) {
  //   try {
  //     return await prisma.user.update({
  //       where: { username },
  //       data: { password: newPassword },
  //     });
  //   } catch (error) {
  //     console.error('Error updating password for user:', username, error);
  //     throw new Error('Failed to update password');
  //   }
  // }

  // passwordChangedAt: now when the user chose it themselves; null when an
  // admin set it, forcing the user to pick a new one at next login.
  async updatePasswordByUserId(userId: number, newPassword: string, updatedBy: string, passwordChangedAt: Date | null) {
    return prisma.user.update({
      where: { id: userId },
      data: { password: newPassword, updatedBy: updatedBy, passwordChangedAt },
    });
  }
  async deleteUserByUsername(userId: number) {
    return prisma.user.delete({
      where: { id: userId },
    });
  };

  // ---- Mobile refresh tokens ----
  // Refresh tokens are stored as SHA-256 hashes (a DB dump no longer yields
  // usable 30-day sessions). Lookups also accept a row holding the raw token,
  // so phones signed in before this change keep working until it expires.
  async createMobileRefreshToken(userId: number, token: string, expiresAt: Date) {
    return prisma.mobileRefreshToken.create({
      data: { userId, token: hashRefreshToken(token), expiresAt },
    });
  }

  async findValidMobileRefreshToken(token: string) {
    return prisma.mobileRefreshToken.findFirst({
      where: {
        token: { in: refreshTokenForms(token) },
        revoked: false,
        expiresAt: { gt: new Date() },
      },
      include: { user: true },
    });
  }

  async revokeMobileRefreshToken(token: string) {
    return prisma.mobileRefreshToken.updateMany({
      where: { token: { in: refreshTokenForms(token) } },
      data: { revoked: true },
    });
  }
// Store a new token for a user session
// async storeToken(data: any){
//   return prisma.activeToken.create({
//     data
//   });
// };
// async updateTokenStatus(token: string, data: any){
//   return prisma.activeToken.updateMany({
//     where: {
//       token: token,
//       isActive: true
//     },
//     data
//   });
// };
// async getActiveSessions(){
//   return prisma.activeToken.findMany({
//     where: { isActive: true },
//     include: { user: true }
//   });
// };
// async findActiveTokenByUserId(userId: number){
//   return prisma.activeToken.findFirst({
//     where: {
//       userId: userId,
//       isActive: true
//     }
//   });
// };

}

export default new AppointmentRepository();

