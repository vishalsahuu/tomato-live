import bcrypt from 'bcryptjs';
import { db, type Tx } from '../db/client';
import { AppError } from '../lib/errors';
import type { Role } from '../lib/orderState';
import { findUserByEmail, insertUser } from '../repositories/users';
import { issueToken } from './token';

export const hashPassword = (password: string) => bcrypt.hash(password, 12);
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', 12);

const isUniqueViolation = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code === '23505' || e.cause?.code === '23505';
};

export async function register(
  input: { email: string; password: string },
  role: Role,
  createProfile: (tx: Tx, userId: string) => Promise<string>,
) {
  const passwordHash = await hashPassword(input.password);
  try {
    return await db.transaction(async (tx) => {
      const user = await insertUser(tx, input.email, passwordHash, role);
      const id = await createProfile(tx, user.id);
      return { id, role, token: issueToken(user.id) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
    throw err;
  }
}

export async function loginUser(email: string, password: string) {
  const user = await findUserByEmail(email);
  const valid = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !valid || !user.isActive) throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  return { token: issueToken(user.id), role: user.role };
}
