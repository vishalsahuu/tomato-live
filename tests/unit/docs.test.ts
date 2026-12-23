import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { ZodTypeAny } from 'zod';
import { openApiDocument as doc } from '../../src/docs/openapi';
import { containsNul } from '../../src/lib/json';
import { ORDER_STATUSES } from '../../src/lib/orderState';
import * as s from '../../src/validators/schemas';

type Operation = {
  security?: unknown;
  parameters?: { name: string; in: string }[];
  requestBody?: { content: { 'application/json': { schema: { $ref: string }; example: unknown } } };
  responses: Record<string, unknown>;
};
const paths = doc.paths as unknown as Record<string, Record<string, Operation>>;
const schemas = doc.components.schemas as unknown as Record<string, { properties: Record<string, unknown> }>;
const operations = Object.entries(paths).flatMap(([path, item]) =>
  Object.entries(item).map(([method, op]) => ({ key: `${method.toUpperCase()} ${path}`, path, op })),
);
const source = (file: string) => readFileSync(file, 'utf8');

describe('OpenAPI document', () => {
  it('documents exactly the implemented routes', () => {
    const find = (file: string, pattern: RegExp, prefix: string) =>
      [...source(file).matchAll(pattern)].map((m) => `${m[1].toUpperCase()} ${prefix}${m[2].replace(/:(\w+)/g, '{$1}')}`);
    const implemented = [
      ...find('src/app.ts', /app\.(get|post|put|patch|delete)\('([^']+)'/g, ''),
      ...find('src/routes/index.ts', /router\.(get|post|put|patch|delete)\('([^']+)'/g, '/api'),
    ];
    assert.deepEqual(operations.map((o) => o.key).sort(), implemented.sort());
  });

  it('marks authenticated routes and path parameters', () => {
    const secured = operations.filter((o) => o.op.security).map((o) => o.key).sort();
    assert.deepEqual(secured, [
      'GET /api/orders/{id}',
      'GET /api/orders/{id}/track',
      'GET /api/riders/{id}/offers',
      'POST /api/orders',
      'POST /api/orders/{id}/status',
      'POST /api/riders/{id}/location',
      'POST /api/riders/{id}/offers/{offerId}/accept',
      'POST /api/riders/{id}/offers/{offerId}/reject',
      'POST /api/support/ask',
    ]);
    for (const { path, op } of operations) {
      const declared = (op.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name);
      assert.deepEqual(declared, [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]), path);
    }
  });

  it('has no dangling references', () => {
    for (const [, name] of JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)) {
      assert.ok(schemas[name], name);
    }
  });

  it('lists every error code the source can raise', () => {
    const files = [
      'lib/errors.ts',
      'middleware/auth.ts',
      'middleware/http.ts',
      'services/auth.ts',
      'services/orders.ts',
      'services/payments.ts',
      'services/locations.ts',
      'services/dispatch.ts',
      'services/tracking.ts',
    ];
    const codes = files.flatMap((f) => [...source(`src/${f}`).matchAll(/AppError\([^,()]+,\s*'([A-Z_]+)'/g)].map((m) => m[1]));
    const text = JSON.stringify(doc);
    // TOTAL_TOO_LARGE is unreachable: the validators cap a total at 500,000,000.
    for (const code of codes.filter((c) => c !== 'TOTAL_TOO_LARGE')) assert.ok(text.includes(code), code);
  });

  it('has request examples and properties that match the validators', () => {
    const validators: Record<string, ZodTypeAny> = {
      RegisterCustomer: s.registerCustomer,
      RegisterRestaurant: s.registerRestaurant,
      RegisterRider: s.registerRider,
      Login: s.login,
      CreateOrder: s.createOrder,
      UpdateStatus: s.updateStatus,
      RiderLocation: s.riderLocation,
      SupportAsk: s.supportAsk,
      WebhookEvent: s.webhookEvent,
      EvalActors: s.evalActors,
    };
    let checked = 0;
    for (const { key, op } of operations) {
      if (!op.requestBody) continue;
      const { schema, example } = op.requestBody.content['application/json'];
      const name = schema.$ref.split('/').pop() as string;
      const validator = validators[name];
      assert.ok(validator.safeParse(example).success, key);
      const shape = (validator as unknown as { shape: Record<string, unknown> }).shape;
      assert.deepEqual(Object.keys(schemas[name].properties).sort(), Object.keys(shape).sort(), name);
      checked++;
    }
    assert.equal(checked, Object.keys(validators).length);
    assert.deepEqual((schemas.OrderStatus as unknown as { enum: string[] }).enum, [...ORDER_STATUSES]);
  });
});

describe('NUL detection for jsonb payloads', () => {
  it('finds NUL in nested keys and values only', () => {
    assert.ok(containsNul({ a: [{ b: 'x\0' }] }));
    assert.ok(containsNul({ 'k\0': 1 }));
    assert.ok(!containsNul(JSON.parse('{"a":"\\\\u0000","b":[1,null,true]}')));
  });
});
