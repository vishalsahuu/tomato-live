import type { Request, RequestHandler } from 'express';
import { AppError } from '../lib/errors';
import type { Role } from '../lib/orderState';
import { findUserById } from '../repositories/users';
import { verifyToken } from '../services/token';

export interface Actor { userId: string; role: Role }
const actors = new WeakMap<Request, Actor>();

export function actorOf(req: Request): Actor {
  const actor = actors.get(req);
  if (!actor) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required');
  return actor;
}

export const authenticate: RequestHandler = (req, _res, next) => {
  void (async () => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const userId = token ? verifyToken(token) : null;
    // Role and active flag come from the database, so revocation is immediate.
    const user = userId ? await findUserById(userId) : undefined;
    if (!user?.isActive) throw new AppError(401, 'UNAUTHENTICATED', 'Invalid or missing token');
    actors.set(req, { userId: user.id, role: user.role });
    next();
  })().catch(next);
};

export const requireRole =
  (...roles: Role[]): RequestHandler =>
  (req, _res, next) => {
    next(roles.includes(actorOf(req).role) ? undefined : new AppError(403, 'FORBIDDEN', 'Insufficient role'));
  };
