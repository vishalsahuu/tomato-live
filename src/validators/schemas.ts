import { z } from 'zod';
import { ORDER_STATUSES } from '../lib/orderState';

export const coordinates = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
}).strict();

// PostgreSQL text columns cannot store NUL bytes.
const text = (max: number) =>
  z.string().trim().min(1).max(max).refine((v) => !v.includes('\0'), 'must not contain NUL');

const account = {
  email: z.string().trim().toLowerCase().email().max(254),
  // bcrypt only reads the first 72 bytes
  password: z.string().min(8).refine((v) => Buffer.byteLength(v) <= 72, 'password too long'),
  name: text(100),
};
export const registerCustomer = z.object(account).strict();
export const registerRestaurant = z.object({ ...account, location: coordinates }).strict();
export const registerRider = z.object({ ...account, capacity: z.number().int().min(1).max(10).default(1) }).strict();
export const login = z.object({ email: account.email, password: z.string().min(1).max(200) }).strict();

export const createOrder = z
  .object({
    restaurantId: z.string().uuid(),
    deliveryLocation: coordinates,
    items: z
      .array(z.object({
        name: text(200),
        quantity: z.number().int().min(1).max(100),
        price: z.number().int().min(1).max(100000),
      }).strict())
      .min(1)
      .max(50),
  })
  .strict();

export const idParams = z.object({ id: z.string().uuid() });
export const offerParams = z.object({ id: z.string().uuid(), offerId: z.string().uuid() });
export const updateStatus = z.object({ status: z.enum(ORDER_STATUSES) }).strict();
export const idempotencyKey = z.string().min(1).max(255).optional();

export const riderLocation = z
  .object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    isAvailable: z.boolean().optional(),
  })
  .strict();

export const supportAsk = z
  .object({
    orderId: z.string().uuid().optional(),
    question: text(500),
  })
  .strict();

export const webhookEvent = z.object({ id: text(255), type: text(100), data: z.unknown() });
export const paymentData = z.object({ order_id: z.string().uuid(), amount: z.number().int().positive().max(2147483647) });

const count = z.number().int().min(0).max(200);
export const evalActors = z
  .object({ riders: count, restaurants: count, customers: count, near: coordinates, rider_capacity: z.number().int().min(1).max(10) })
  .strict();
