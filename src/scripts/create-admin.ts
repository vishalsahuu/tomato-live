import { db, pool } from '../db/client';
import { loggable } from '../lib/errors';
import { insertUser } from '../repositories/users';
import { hashPassword } from '../services/auth';

async function main() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password || password.length < 12) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters)');
  const hash = await hashPassword(password);
  await db.transaction((tx) => insertUser(tx, email, hash, 'ADMIN'));
  await pool.end();
}

main().catch((err) => {
  const cause = loggable(err);
  console.error(cause instanceof Error ? cause.message : cause);
  process.exit(1);
});
