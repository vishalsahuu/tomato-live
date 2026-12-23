export const ROLES = ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] as const;
export type Role = (typeof ROLES)[number];
export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** from -> to -> roles allowed. Ownership is checked separately. */
const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>> = {
  PLACED: { ACCEPTED: ['RESTAURANT', 'ADMIN'], CANCELLED: ['CUSTOMER', 'RESTAURANT', 'ADMIN'] },
  ACCEPTED: { READY: ['RESTAURANT', 'ADMIN'], CANCELLED: ['RESTAURANT', 'ADMIN'] },
  READY: { PICKED_UP: ['RIDER', 'ADMIN'], CANCELLED: ['ADMIN'] },
  PICKED_UP: { DELIVERED: ['RIDER', 'ADMIN'] },
  DELIVERED: {},
  CANCELLED: {},
};

export type TransitionResult = 'OK' | 'ILLEGAL' | 'FORBIDDEN' | 'PAYMENT_REQUIRED';

export function checkTransition(from: OrderStatus, to: OrderStatus, role: Role, paid: boolean): TransitionResult {
  const roles = TRANSITIONS[from][to];
  if (!roles) return 'ILLEGAL';
  if (!roles.includes(role)) return 'FORBIDDEN';
  if (to === 'ACCEPTED' && !paid) return 'PAYMENT_REQUIRED';
  return 'OK';
}
