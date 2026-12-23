import { db, pool } from '../db/client';
import { findUserByEmail, insertCustomer, insertRestaurant, insertRider, insertUser } from '../repositories/users';
import { hashPassword } from '../services/auth';
import { syncRiderLocationToRedis } from '../services/locations';
import { redis } from '../config/redis';

const DEMO_PASSWORD = process.env.SEED_PASSWORD ?? 'TomatoDemo123!';
const CENTER = { lat: 29.95, lng: 76.82 };

async function ensureUser(
  email: string,
  role: 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN',
  setup?: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: string) => Promise<void>,
) {
  const existing = await findUserByEmail(email);
  if (existing) {
    console.log(`exists: ${role} ${email}`);
    return;
  }
  const hash = await hashPassword(DEMO_PASSWORD);
  await db.transaction(async (tx) => {
    const user = await insertUser(tx, email, hash, role);
    if (setup) await setup(tx, user.id);
  });
  console.log(`created: ${role} ${email}`);
}

async function main() {
  await ensureUser('customer@tomato.demo', 'CUSTOMER', async (tx, userId) => {
    await insertCustomer(tx, userId, 'Demo Customer');
  });
  await ensureUser('restaurant@tomato.demo', 'RESTAURANT', async (tx, userId) => {
    await insertRestaurant(tx, userId, 'Demo Kitchen', CENTER);
  });
  await ensureUser('rider@tomato.demo', 'RIDER', async (tx, userId) => {
    const riderId = await insertRider(tx, userId, 'Demo Rider', 2, CENTER, { isOnline: true });
    await syncRiderLocationToRedis(riderId, CENTER, true, new Date());
  });
  await ensureUser('admin@tomato.demo', 'ADMIN');
  console.log(`Seed complete. Password for demo accounts: ${DEMO_PASSWORD}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await redis.quit().catch(() => undefined);
    await pool.end().catch(() => undefined);
  });
