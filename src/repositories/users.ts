import { eq } from 'drizzle-orm';
import { db, type Tx } from '../db/client';
import { customers, point, restaurants, riderLocations, riders, users } from '../db/schema';
import type { Role } from '../lib/orderState';

export async function findUserById(id: string) {
  const [user] = await db.select().from(users).where(eq(users.id, id));
  return user;
}

export async function findUserByEmail(email: string) {
  const [user] = await db.select().from(users).where(eq(users.email, email));
  return user;
}

export async function findRiderById(id: string) {
  const [rider] = await db.select().from(riders).where(eq(riders.id, id));
  return rider;
}

export async function insertUser(tx: Tx, email: string, passwordHash: string, role: Role) {
  const [user] = await tx.insert(users).values({ email, passwordHash, role }).returning();
  return user;
}

export async function insertCustomer(tx: Tx, userId: string, name: string) {
  const [row] = await tx.insert(customers).values({ userId, name }).returning({ id: customers.id });
  return row.id;
}

export async function insertRestaurant(tx: Tx, userId: string, name: string, location: { lat: number; lng: number }) {
  const [row] = await tx.insert(restaurants).values({ userId, name, location: point(location) }).returning({ id: restaurants.id });
  return row.id;
}

export async function insertRider(
  tx: Tx,
  userId: string,
  name: string,
  capacity: number,
  location?: { lat: number; lng: number },
  options?: { isOnline?: boolean },
) {
  const isOnline = options?.isOnline ?? Boolean(location);
  const lastSeenAt = location && isOnline ? new Date() : null;
  const [row] = await tx
    .insert(riders)
    .values({ userId, name, capacity, isOnline, lastSeenAt })
    .returning({ id: riders.id });
  if (location) {
    await tx.insert(riderLocations).values({ riderId: row.id, location: point(location) });
  }
  return row.id;
}
