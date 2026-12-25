/** Query mappings only. migrations/*.sql is the source of truth for constraints. */
import { sql, type SQL } from 'drizzle-orm';
import { boolean, customType, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { OrderStatus, Role } from '../lib/orderState';

export type DispatchStatus =
  | 'NOT_STARTED'
  | 'PENDING'
  | 'OFFERED'
  | 'ASSIGNED'
  | 'NO_RIDER_AVAILABLE'
  | 'CANCELLED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED';

const geography = customType<{ data: string }>({ dataType: () => 'geography(Point,4326)' });
export const point = (p: { lat: number; lng: number }): SQL<string> =>
  sql<string>`ST_SetSRID(ST_MakePoint(${p.lng}, ${p.lat}), 4326)::geography`;

const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

export const users = pgTable('users', {
  id: id(),
  email: text('email').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').$type<Role>().notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
export const customers = pgTable('customers', {
  id: id(),
  userId: uuid('user_id').notNull(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});
export const restaurants = pgTable('restaurants', {
  id: id(),
  userId: uuid('user_id').notNull(),
  name: text('name').notNull(),
  location: geography('location').notNull(),
  createdAt: createdAt(),
});
export const menuItems = pgTable('menu_items', {
  id: id(),
  restaurantId: uuid('restaurant_id').notNull(),
  name: text('name').notNull(),
  unitPrice: integer('unit_price').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
export const riders = pgTable('riders', {
  id: id(),
  userId: uuid('user_id').notNull(),
  name: text('name').notNull(),
  capacity: integer('capacity').notNull().default(1),
  isAvailable: boolean('is_available').notNull().default(true),
  isOnline: boolean('is_online').notNull().default(false),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
export const riderLocations = pgTable('rider_locations', {
  id: id(),
  riderId: uuid('rider_id').notNull(),
  location: geography('location').notNull(),
  updatedAt: updatedAt(),
});
export const orders = pgTable('orders', {
  id: id(),
  customerId: uuid('customer_id').notNull(),
  restaurantId: uuid('restaurant_id').notNull(),
  status: text('status').$type<OrderStatus>().notNull().default('PLACED'),
  total: integer('total').notNull(),
  deliveryLocation: geography('delivery_location').notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  readyAt: timestamp('ready_at', { withTimezone: true }),
  pickedUpAt: timestamp('picked_up_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  dispatchStatus: text('dispatch_status').$type<DispatchStatus>().notNull().default('NOT_STARTED'),
  lastPaymentError: text('last_payment_error'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
export const orderItems = pgTable('order_items', {
  id: id(),
  orderId: uuid('order_id').notNull(),
  name: text('name').notNull(),
  quantity: integer('quantity').notNull(),
  unitPrice: integer('unit_price').notNull(),
});
export const orderStatusHistory = pgTable('order_status_history', {
  id: id(),
  orderId: uuid('order_id').notNull(),
  fromStatus: text('from_status').$type<OrderStatus | null>(),
  toStatus: text('to_status').$type<OrderStatus>().notNull(),
  actorUserId: uuid('actor_user_id'),
  actorRole: text('actor_role'),
  note: text('note'),
  createdAt: createdAt(),
});
export const payments = pgTable('payments', {
  id: id(),
  orderId: uuid('order_id').notNull(),
  eventId: text('event_id').notNull(),
  amount: integer('amount').notNull(),
  status: text('status').$type<'SUCCEEDED' | 'REFUND_PENDING'>().notNull(),
  updatedAt: updatedAt(),
});
export const webhookEvents = pgTable('webhook_events', {
  id: id(),
  eventId: text('event_id').notNull().unique(),
  type: text('type').notNull(),
  payload: jsonb('payload').notNull(),
});
export const riderOffers = pgTable('rider_offers', {
  id: id(),
  orderId: uuid('order_id').notNull(),
  riderId: uuid('rider_id').notNull(),
  status: text('status').$type<OfferStatus>().notNull().default('PENDING'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
export const dispatchAssignments = pgTable('dispatch_assignments', {
  id: id(),
  orderId: uuid('order_id').notNull(),
  riderId: uuid('rider_id').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
export const idempotencyRecords = pgTable('idempotency_records', {
  id: id(),
  userId: uuid('user_id').notNull(),
  key: text('key').notNull(),
  requestHash: text('request_hash').notNull(),
  orderId: uuid('order_id'),
  createdAt: createdAt(),
});
