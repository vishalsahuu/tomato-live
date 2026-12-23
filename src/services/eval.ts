import { randomBytes, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { db, type Tx } from '../db/client';
import type { Role } from '../lib/orderState';
import { insertCustomer, insertRestaurant, insertRider, insertUser } from '../repositories/users';
import type { evalActors } from '../validators/schemas';
import { hashPassword } from './auth';
import { syncRiderLocationToRedis } from './locations';
import { issueToken } from './token';

export async function createActors(input: z.infer<typeof evalActors>) {
  // Nobody knows this password: eval actors authenticate with the returned token only.
  const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
  const near = () => ({
    lat: Math.max(-90, Math.min(90, input.near.lat + (Math.random() - 0.5) * 0.01)),
    lng: Math.max(-180, Math.min(180, input.near.lng + (Math.random() - 0.5) * 0.01)),
  });

  const riderCoords: { id: string; location: { lat: number; lng: number } }[] = [];
  const created = await db.transaction(async (tx) => {
    async function make(count: number, role: Role, profile: (t: Tx, userId: string) => Promise<string>) {
      const out: { id: string; token: string }[] = [];
      for (let i = 0; i < count; i++) {
        const user = await insertUser(tx, `eval-${randomUUID()}@eval.invalid`, passwordHash, role);
        out.push({ id: await profile(tx, user.id), token: issueToken(user.id) });
      }
      return out;
    }
    const riders = await make(input.riders, 'RIDER', async (t, u) => {
      const loc = near();
      const id = await insertRider(t, u, 'Eval Rider', input.rider_capacity, loc, { isOnline: true });
      riderCoords.push({ id, location: loc });
      return id;
    });
    const restaurants = await make(input.restaurants, 'RESTAURANT', (t, u) => insertRestaurant(t, u, 'Eval Restaurant', near()));
    const customers = await make(input.customers, 'CUSTOMER', (t, u) => insertCustomer(t, u, 'Eval Customer'));
    return { riders: riders.map((r) => ({ ...r, capacity: input.rider_capacity })), restaurants, customers };
  });

  // Register generated riders in Redis GEO so they are immediately discoverable by the dispatch engine.
  const now = new Date();
  await Promise.all(
    riderCoords.map((rc) => syncRiderLocationToRedis(rc.id, rc.location, true, now)),
  );

  return created;
}
