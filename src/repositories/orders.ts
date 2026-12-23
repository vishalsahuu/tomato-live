import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db, type Tx } from '../db/client';
import {
  customers,
  dispatchAssignments,
  orderItems,
  orders,
  orderStatusHistory,
  payments,
  restaurants,
  riderOffers,
  riders,
} from '../db/schema';
import type { Coordinates } from '../lib/geo';
import type { OrderStatus, Role } from '../lib/orderState';
import type { Actor } from '../middleware/auth';

export async function lockOrder(tx: Tx, id: string) {
  const [order] = await tx.select().from(orders).where(eq(orders.id, id)).for('update');
  return order;
}

export async function findOrder(tx: Tx, id: string) {
  const [order] = await tx.select().from(orders).where(eq(orders.id, id));
  return order;
}

export async function findPayment(tx: Tx, orderId: string) {
  const [payment] = await tx.select().from(payments).where(eq(payments.orderId, orderId));
  return payment;
}

/** Whether this actor is a party to the order. */
export async function canAccess(tx: Tx, actor: Actor, order: { id: string; customerId: string; restaurantId: string }) {
  if (actor.role === 'ADMIN') return true;
  if (actor.role === 'CUSTOMER') {
    const rows = await tx.select({ id: customers.id }).from(customers)
      .where(and(eq(customers.id, order.customerId), eq(customers.userId, actor.userId)));
    return rows.length > 0;
  }
  if (actor.role === 'RESTAURANT') {
    const rows = await tx.select({ id: restaurants.id }).from(restaurants)
      .where(and(eq(restaurants.id, order.restaurantId), eq(restaurants.userId, actor.userId)));
    return rows.length > 0;
  }
  const rows = await tx.select({ id: riders.id }).from(dispatchAssignments)
    .innerJoin(riders, eq(riders.id, dispatchAssignments.riderId))
    .where(and(eq(dispatchAssignments.orderId, order.id), eq(riders.userId, actor.userId)));
  return rows.length > 0;
}

export async function recordHistory(
  tx: Tx,
  entry: {
    orderId: string;
    fromStatus: OrderStatus | null;
    toStatus: OrderStatus;
    actorUserId?: string | null;
    actorRole?: Role | 'SYSTEM' | 'PAYMENT' | null;
    note?: string | null;
  },
) {
  await tx.insert(orderStatusHistory).values({
    orderId: entry.orderId,
    fromStatus: entry.fromStatus,
    toStatus: entry.toStatus,
    actorUserId: entry.actorUserId ?? null,
    actorRole: entry.actorRole ?? null,
    note: entry.note ?? null,
  });
}

export async function getOrderHistory(tx: Tx, orderId: string) {
  return tx
    .select({
      fromStatus: orderStatusHistory.fromStatus,
      toStatus: orderStatusHistory.toStatus,
      actorRole: orderStatusHistory.actorRole,
      note: orderStatusHistory.note,
      createdAt: orderStatusHistory.createdAt,
    })
    .from(orderStatusHistory)
    .where(eq(orderStatusHistory.orderId, orderId))
    .orderBy(asc(orderStatusHistory.createdAt));
}

export async function getOrderItems(tx: Tx, orderId: string) {
  return tx
    .select({
      name: orderItems.name,
      quantity: orderItems.quantity,
      unitPrice: orderItems.unitPrice,
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId));
}

export async function getAssignment(tx: Tx, orderId: string) {
  const [row] = await tx
    .select({
      riderId: dispatchAssignments.riderId,
      riderName: riders.name,
      assignedAt: dispatchAssignments.createdAt,
    })
    .from(dispatchAssignments)
    .innerJoin(riders, eq(riders.id, dispatchAssignments.riderId))
    .where(eq(dispatchAssignments.orderId, orderId));
  return row ?? null;
}

export async function getOrderCoords(tx: Tx, orderId: string): Promise<{
  delivery: Coordinates | null;
  restaurant: Coordinates | null;
  restaurantName: string | null;
}> {
  const result = await tx.execute<{
    d_lat: number | null;
    d_lng: number | null;
    r_lat: number | null;
    r_lng: number | null;
    r_name: string | null;
  }>(sql`
    SELECT
      ST_Y(o.delivery_location::geometry) AS d_lat,
      ST_X(o.delivery_location::geometry) AS d_lng,
      ST_Y(r.location::geometry) AS r_lat,
      ST_X(r.location::geometry) AS r_lng,
      r.name AS r_name
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    WHERE o.id = ${orderId}
  `);
  const row = result.rows[0];
  if (!row) return { delivery: null, restaurant: null, restaurantName: null };
  return {
    delivery: row.d_lat !== null && row.d_lng !== null ? { lat: Number(row.d_lat), lng: Number(row.d_lng) } : null,
    restaurant: row.r_lat !== null && row.r_lng !== null ? { lat: Number(row.r_lat), lng: Number(row.r_lng) } : null,
    restaurantName: row.r_name,
  };
}

export async function getOfferSummary(tx: Tx, orderId: string) {
  const rows = await tx
    .select({ status: riderOffers.status, count: sql<number>`count(*)::int` })
    .from(riderOffers)
    .where(eq(riderOffers.orderId, orderId))
    .groupBy(riderOffers.status);
  const summary = { total: 0, pending: 0, accepted: 0, rejected: 0, expired: 0 };
  for (const r of rows) {
    const n = Number(r.count);
    summary.total += n;
    if (r.status === 'PENDING') summary.pending = n;
    else if (r.status === 'ACCEPTED') summary.accepted = n;
    else if (r.status === 'REJECTED') summary.rejected = n;
    else if (r.status === 'EXPIRED') summary.expired = n;
  }
  return summary;
}

export async function getActiveAssignedOrdersForRider(riderId: string) {
  return db
    .select({ id: orders.id, status: orders.status })
    .from(dispatchAssignments)
    .innerJoin(orders, eq(orders.id, dispatchAssignments.orderId))
    .where(and(eq(dispatchAssignments.riderId, riderId), inArray(orders.status, ['READY', 'PICKED_UP'])));
}
