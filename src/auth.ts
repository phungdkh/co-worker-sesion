import type { AuthUser } from './config.js';

export class AuthService {
  private tokens: Map<string, AuthUser>;
  private revokedUsers = new Set<string>();

  constructor(tokenMap: Record<string, AuthUser>) {
    this.tokens = new Map(Object.entries(tokenMap));
  }

  authenticateBearer(headerOrToken?: string | null): AuthUser | null {
    if (!headerOrToken) return null;
    const token = headerOrToken.startsWith('Bearer ')
      ? headerOrToken.slice(7).trim()
      : headerOrToken.trim();
    if (!token) return null;
    const user = this.tokens.get(token);
    if (!user || this.revokedUsers.has(user.userId)) return null;
    return user;
  }

  revokeUser(userId: string): void {
    this.revokedUsers.add(userId);
  }

  restoreUser(userId: string): void {
    this.revokedUsers.delete(userId);
  }

  listTeamMembers(teamId: string): AuthUser[] {
    const seen = new Set<string>();
    const members: AuthUser[] = [];
    for (const user of this.tokens.values()) {
      if (user.teamId === teamId && !this.revokedUsers.has(user.userId) && !seen.has(user.userId)) {
        seen.add(user.userId);
        members.push(user);
      }
    }
    return members;
  }
}
