import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { clientError, loggable } from '../../src/lib/errors';
import { checkTransition, ORDER_STATUSES, ROLES } from '../../src/lib/orderState';
import { requestHash } from '../../src/lib/requestHash';
import { sign, verifySignature } from '../../src/lib/signature';
import { createOrder, evalActors } from '../../src/validators/schemas';

const secret = 'whsec_aiopen_r2_test';
const body = Buffer.from('{"id":"event_123","data":{"amount":500}}');
const now = 1_800_000_000;
const verify = (header?: string, raw = body) => verifySignature(header, raw, secret, 300, now);

describe('webhook signature', () => {
  it('matches the specified HMAC construction', () => {
    const v1 = createHmac('sha256', secret).update(`${now}.${body.toString()}`).digest('hex');
    assert.equal(sign(body, secret, now), `t=${now},v1=${v1}`);
    assert.equal(verify(`t=${now},v1=${v1}`), 'OK');
  });
  it('rejects a tampered body or wrong secret', () => {
    assert.equal(verify(sign(body, secret, now), Buffer.from(`${body} `)), 'MISMATCH');
    assert.equal(verify(sign(body, 'wrong', now)), 'MISMATCH');
  });
  it('rejects stale and future timestamps', () => {
    assert.equal(verify(sign(body, secret, now - 301)), 'STALE');
    assert.equal(verify(sign(body, secret, now + 301)), 'STALE');
    assert.equal(verify(sign(body, secret, now - 300)), 'OK');
  });
  it('rejects malformed headers', () => {
    for (const h of [undefined, '', 't=1', `t=${now},v1=zz`, `v1=${'a'.repeat(64)},t=${now}`]) {
      assert.equal(verify(h), 'MALFORMED');
    }
  });
});

describe('order state machine', () => {
  it('allows the happy path', () => {
    assert.equal(checkTransition('PLACED', 'ACCEPTED', 'RESTAURANT', true), 'OK');
    assert.equal(checkTransition('ACCEPTED', 'READY', 'RESTAURANT', true), 'OK');
    assert.equal(checkTransition('READY', 'PICKED_UP', 'RIDER', true), 'OK');
    assert.equal(checkTransition('PICKED_UP', 'DELIVERED', 'RIDER', true), 'OK');
  });
  it('rejects skips, reversals, repeats and terminal states', () => {
    assert.equal(checkTransition('PLACED', 'READY', 'ADMIN', true), 'ILLEGAL');
    assert.equal(checkTransition('READY', 'ACCEPTED', 'ADMIN', true), 'ILLEGAL');
    for (const to of ORDER_STATUSES) {
      assert.equal(checkTransition('DELIVERED', to, 'ADMIN', true), 'ILLEGAL');
      assert.equal(checkTransition('CANCELLED', to, 'ADMIN', true), 'ILLEGAL');
      assert.equal(checkTransition(to, to, 'ADMIN', true), 'ILLEGAL');
    }
  });
  it('matches the full table for every from, to, role and payment state', () => {
    const allowed: Record<string, string[]> = {
      'PLACED>ACCEPTED': ['RESTAURANT', 'ADMIN'],
      'PLACED>CANCELLED': ['CUSTOMER', 'RESTAURANT', 'ADMIN'],
      'ACCEPTED>READY': ['RESTAURANT', 'ADMIN'],
      'ACCEPTED>CANCELLED': ['RESTAURANT', 'ADMIN'],
      'READY>PICKED_UP': ['RIDER', 'ADMIN'],
      'READY>CANCELLED': ['ADMIN'],
      'PICKED_UP>DELIVERED': ['RIDER', 'ADMIN'],
    };
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        for (const role of ROLES) {
          for (const paid of [true, false]) {
            const roles = allowed[`${from}>${to}`];
            const expected = !roles ? 'ILLEGAL' : !roles.includes(role) ? 'FORBIDDEN'
              : to === 'ACCEPTED' && !paid ? 'PAYMENT_REQUIRED' : 'OK';
            assert.equal(checkTransition(from, to, role, paid), expected, `${from}>${to} ${role} paid=${paid}`);
          }
        }
      }
    }
  });
  it('enforces payment and roles', () => {
    assert.equal(checkTransition('PLACED', 'ACCEPTED', 'ADMIN', false), 'PAYMENT_REQUIRED');
    assert.equal(checkTransition('PLACED', 'ACCEPTED', 'CUSTOMER', true), 'FORBIDDEN');
    assert.equal(checkTransition('ACCEPTED', 'CANCELLED', 'CUSTOMER', true), 'FORBIDDEN');
  });
});

describe('idempotency hash', () => {
  it('ignores key order but not values', () => {
    assert.equal(requestHash({ a: 1, b: [{ c: 2, d: 3 }] }), requestHash({ b: [{ d: 3, c: 2 }], a: 1 }));
    assert.notEqual(requestHash({ a: 1 }), requestHash({ a: 2 }));
  });
});

describe('client error mapping', () => {
  it('keeps 4xx statuses from body-parser and the router', () => {
    assert.equal(clientError({ status: 415, type: 'charset.unsupported' })?.status, 415);
    assert.equal(clientError(Object.assign(new URIError('bad escape'), { status: 400 }))?.status, 400);
    assert.equal(clientError({ status: 400, type: 'entity.parse.failed' })?.code, 'INVALID_JSON');
    assert.equal(clientError(new Error('boom')), undefined);
    assert.equal(clientError({ status: 503 }), undefined);
  });
});

describe('loggable errors', () => {
  it('drops the wrapper that repeats query parameters', () => {
    const cause = new Error('duplicate key');
    assert.equal(loggable(Object.assign(new Error('Failed query'), { query: 'insert', params: ['secret'], cause })), cause);
    assert.ok(!String(loggable({ query: 'select', params: ['secret'] })).includes('secret'));
    assert.equal(loggable(cause), cause);
  });
});

describe('request validation', () => {
  const order = {
    restaurantId: '00000000-0000-4000-8000-000000000000',
    deliveryLocation: { lat: 29.9695, lng: 76.8783 },
    items: [{ name: 'Thali', quantity: 2, price: 250 }],
  };
  it('accepts a valid order and rejects NUL bytes and unknown fields', () => {
    assert.ok(createOrder.safeParse(order).success);
    assert.ok(!createOrder.safeParse({ ...order, items: [{ name: 'a\0b', quantity: 1, price: 1 }] }).success);
    assert.ok(!createOrder.safeParse({ ...order, total: 1 }).success);
  });
  it('accepts the specified evaluation actor request', () => {
    const body = { riders: 10, restaurants: 5, customers: 10, near: order.deliveryLocation, rider_capacity: 2 };
    assert.ok(evalActors.safeParse(body).success);
  });
});
