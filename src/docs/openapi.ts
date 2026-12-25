/** OpenAPI description of the implemented API. tests/unit/docs.test.ts keeps it in step with the routes and validators. */

type Json = Record<string, unknown>;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const content = (schema: Json, example?: unknown) => ({
  'application/json': { schema, ...(example === undefined ? {} : { example }) },
});
const body = (name: string, example: unknown) => ({ required: true, content: content(ref(name), example) });
const ok = (description: string, name: string) => ({ description, content: content(ref(name)) });
const error = (...codes: string[]) => ({ description: codes.join(', '), content: content(ref('Error')) });

const badRequest = error('VALIDATION_ERROR', 'INVALID_JSON', 'BAD_REQUEST');
const tooLarge = error('PAYLOAD_TOO_LARGE');
const serverError = error('INTERNAL_ERROR');
const unauthenticated = error('UNAUTHENTICATED');
const rateLimited = {
  description: 'Rate limit exceeded',
  content: { 'text/plain': { schema: { type: 'string' } } },
};
const bearer = [{ bearerAuth: [] }];
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const offerIdParam = { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };

const object = (properties: Json, required = Object.keys(properties)) => ({
  type: 'object', additionalProperties: false, required, properties,
});
const uuid = { type: 'string', format: 'uuid' };
const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const name = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, description: 'Trimmed; no NUL characters' });
const account = {
  email: { type: 'string', format: 'email', maxLength: 254, description: 'Trimmed and lower-cased' },
  password: { type: 'string', minLength: 8, maxLength: 72, description: 'At most 72 bytes' },
  name: name(100),
};
const exampleAccount = { email: 'asha@example.com', password: 'password123', name: 'Asha' };
const point = { lat: 29.9695, lng: 76.8783 };
const exampleId = '00000000-0000-4000-8000-000000000000';

const register = (role: string, schema: string, example: unknown) => ({
  post: {
    tags: ['Auth'],
    summary: `Register a ${role}`,
    requestBody: body(schema, example),
    responses: {
      201: ok('Account created', 'Registration'),
      400: badRequest,
      409: error('EMAIL_TAKEN'),
      413: tooLarge,
      429: rateLimited,
      500: serverError,
    },
  },
});

export const openApiDocument = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '2.0.0',
    description:
      'Real-time food delivery order dispatch, live tracking (SSE), HMAC-verified payments, and grounded AI support. ' +
      'Money is an integer in one currency unit. Errors share the `Error` shape, except 429.',
  },
  tags: [
    { name: 'System' },
    { name: 'Auth' },
    { name: 'Orders' },
    { name: 'Riders' },
    { name: 'Dispatch' },
    { name: 'Tracking' },
    { name: 'Payments' },
    { name: 'Support' },
    { name: 'Evaluation' },
  ],
  paths: {
    '/': {
      get: {
        tags: ['System'],
        summary: 'API landing endpoint (redirects browsers to /docs)',
        responses: {
          200: { description: 'Service metadata JSON for non-HTML clients' },
          302: { description: 'Redirect to Swagger UI at /docs for browser clients' },
        },
      },
    },
    '/health': {
      get: {
        tags: ['System'],
        summary: 'PostgreSQL and Redis health',
        responses: { 200: ok('Both up', 'Health'), 503: ok('At least one down', 'Health'), 500: serverError },
      },
    },
    '/api/auth/register/customer': register('customer', 'RegisterCustomer', exampleAccount),
    '/api/auth/register/restaurant': register('restaurant', 'RegisterRestaurant', { ...exampleAccount, location: point }),
    '/api/auth/register/rider': register('rider', 'RegisterRider', { ...exampleAccount, capacity: 2 }),
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Exchange credentials for a token',
        requestBody: body('Login', { email: exampleAccount.email, password: exampleAccount.password }),
        responses: {
          200: ok('Logged in', 'Session'),
          400: badRequest,
          401: error('INVALID_CREDENTIALS'),
          413: tooLarge,
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order (CUSTOMER)',
        description:
          'The optional Idempotency-Key is scoped to the user and kept for at least 24 hours. Repeating a key with the same ' +
          'body returns the original creation response (status PLACED) with `Idempotent-Replayed: true`. A different body ' +
          'gets 422. A failed request does not consume the key. Without a key every request creates a new order.',
        security: bearer,
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', minLength: 1, maxLength: 255 } }],
        requestBody: body('CreateOrder', {
          restaurantId: exampleId, deliveryLocation: point, items: [{ name: 'Thali', quantity: 2, price: 250 }],
        }),
        responses: {
          201: {
            ...ok('Created, or replayed', 'Order'),
            headers: { 'Idempotent-Replayed': { description: 'Present only on a replay', schema: { type: 'string', enum: ['true'] } } },
          },
          400: badRequest,
          401: unauthenticated,
          403: error('FORBIDDEN'),
          404: error('RESTAURANT_NOT_FOUND'),
          413: tooLarge,
          422: error('IDEMPOTENCY_KEY_REUSED', 'PRICE_MISMATCH'),
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Read an order with history, items, and assignment',
        description: 'Visible to its customer, its restaurant, the assigned rider and ADMIN. Anyone else gets 404.',
        security: bearer,
        parameters: [idParam],
        responses: {
          200: ok('The order details', 'OrderDetail'),
          400: badRequest,
          401: unauthenticated,
          404: error('ORDER_NOT_FOUND'),
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Change order status',
        description: [
          'Allowed transitions (the caller must also be a party to the order, or ADMIN):',
          '',
          '| From | To | Roles |',
          '|---|---|---|',
          '| PLACED | ACCEPTED | RESTAURANT, ADMIN, only once paid (a verified payment already does this) |',
          '| PLACED | CANCELLED | CUSTOMER, RESTAURANT, ADMIN |',
          '| ACCEPTED | READY | RESTAURANT, ADMIN (triggers async BullMQ dispatch) |',
          '| ACCEPTED | CANCELLED | RESTAURANT, ADMIN |',
          '| READY | PICKED_UP | RIDER, ADMIN |',
          '| READY | CANCELLED | ADMIN |',
          '| PICKED_UP | DELIVERED | RIDER, ADMIN |',
          '',
          'DELIVERED and CANCELLED are final. Cancelling a paid order marks the payment REFUND_PENDING.',
        ].join('\n'),
        security: bearer,
        parameters: [idParam],
        requestBody: body('UpdateStatus', { status: 'READY' }),
        responses: {
          200: ok('Updated order', 'Order'),
          400: badRequest,
          401: unauthenticated,
          403: error('FORBIDDEN'),
          404: error('ORDER_NOT_FOUND'),
          409: error('ILLEGAL_TRANSITION', 'PAYMENT_REQUIRED'),
          413: tooLarge,
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Live order tracking stream (Server-Sent Events)',
        description:
          'Streams `snapshot`, `order.status`, `offer.created`, `offer.expired`, `dispatch.no_rider`, `rider.assigned`, ' +
          'and `rider.location` events with recalculated ETA over multiplexed Redis Pub/Sub. Requires the `Authorization: Bearer <token>` header ' +
          '(use fetch-based SSE or an EventSource polyfill in browsers). On reconnect, `Last-Event-ID` is echoed in `reconnectedFrom` alongside a fresh DB snapshot; Redis Pub/Sub is ephemeral and does not provide persistent event replay.',
        security: bearer,
        parameters: [
          idParam,
          { name: 'Last-Event-ID', in: 'header', required: false, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'SSE event stream', content: { 'text/event-stream': { schema: { type: 'string' } } } },
          400: badRequest,
          401: unauthenticated,
          404: error('ORDER_NOT_FOUND'),
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update rider live location and optional availability',
        description:
          'Updates PostGIS + Redis GEO index, marks the rider online, and pushes live location + updated ETA to ' +
          'customers tracking active orders assigned to this rider. Riders silent for 60s are marked offline automatically.',
        security: bearer,
        parameters: [idParam],
        requestBody: body('RiderLocation', { lat: 29.9695, lng: 76.8783, isAvailable: true }),
        responses: {
          200: ok('Location updated', 'RiderLocationResult'),
          400: badRequest,
          401: unauthenticated,
          403: error('FORBIDDEN'),
          404: error('RIDER_NOT_FOUND'),
          413: tooLarge,
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active pending dispatch offers for a rider',
        security: bearer,
        parameters: [idParam],
        responses: {
          200: ok('Pending offers', 'RiderOffersResponse'),
          400: badRequest,
          401: unauthenticated,
          403: error('FORBIDDEN'),
          404: error('RIDER_NOT_FOUND'),
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a pending dispatch offer',
        description:
          'Uses transactional row-level locking (orders -> riders -> rider_offers), enforces 30s expiry using DB clock, ' +
          'enforces rider capacity, and guarantees an order is never assigned to two riders.',
        security: bearer,
        parameters: [idParam, offerIdParam],
        responses: {
          200: ok('Order assigned to rider', 'AcceptOfferResult'),
          400: badRequest,
          401: unauthenticated,
          403: error('FORBIDDEN'),
          404: error('RIDER_NOT_FOUND', 'OFFER_NOT_FOUND', 'ORDER_NOT_FOUND'),
          409: error('OFFER_EXPIRED', 'OFFER_UNAVAILABLE', 'ORDER_NOT_READY', 'ORDER_ALREADY_ASSIGNED', 'RIDER_AT_CAPACITY'),
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Reject a pending offer and trigger re-dispatch',
        security: bearer,
        parameters: [idParam, offerIdParam],
        responses: {
          200: ok('Offer rejected', 'RejectOfferResult'),
          400: badRequest,
          401: unauthenticated,
          403: error('FORBIDDEN'),
          404: error('RIDER_NOT_FOUND', 'OFFER_NOT_FOUND', 'ORDER_NOT_FOUND'),
          409: error('OFFER_UNAVAILABLE'),
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Grounded AI customer support query',
        description:
          'Deterministic rule-based multi-intent parser backed by real database/tracking tool calls ' +
          '(`findLatestCustomerOrder`, `getOrderDetails`, `getOrderHistory`, `getOfferSummary`, `getTrackingSnapshot`, `classifyDelay`). ' +
          'Does not call an external LLM; guarantees zero fabricated status, rider coordinates, or ETA.',
        security: bearer,
        requestBody: body('SupportAsk', { orderId: exampleId, question: 'Why is my order late?' }),
        responses: {
          200: ok('Grounded support answer', 'SupportResponse'),
          400: badRequest,
          401: unauthenticated,
          413: tooLarge,
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/dispatch/status': {
      get: {
        tags: ['Dispatch'],
        summary: 'Live surge level and batching dispatch metrics',
        description:
          'Returns aggregate, non-PII dispatch metrics: current demand/supply ratio, surge multiplier & level, ' +
          'effective search radius, batching boost flag, and count of riders currently carrying batched orders.',
        responses: {
          200: ok('Current surge and dispatch metrics', 'DispatchStatus'),
          429: rateLimited,
          500: serverError,
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Payment provider webhook',
        description:
          'Header `X-Signature: t=<unix seconds>,v1=<hex>`, where hex is HMAC-SHA256 of `<t>.<raw body>` with ' +
          'PAYMENT_WEBHOOK_SECRET. Timestamps outside the tolerance (default 300 s) are rejected.\n\n' +
          'A repeated event id returns `duplicate: true` and changes nothing. Event types other than payment.succeeded ' +
          '(including payment.failed, recorded safely without accepting the order) return `ignored: true`. A second ' +
          'payment.succeeded with a different event id for an already paid order is flagged in order history and returns ' +
          '`ignored: true, duplicatePayment: true`. For payment.succeeded, ' +
          '`data.amount` must equal the order total. A rejected event is not recorded, so it can be retried. A payment for an ' +
          'order that is no longer PLACED is stored as REFUND_PENDING.',
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: body('WebhookEvent', { id: 'event_123', type: 'payment.succeeded', data: { order_id: exampleId, amount: 500 } }),
        responses: {
          200: ok('Processed, duplicate or ignored', 'WebhookReceipt'),
          400: badRequest,
          401: error('SIGNATURE_MALFORMED', 'SIGNATURE_STALE', 'SIGNATURE_MISMATCH'),
          404: error('ORDER_NOT_FOUND'),
          413: tooLarge,
          422: error('AMOUNT_MISMATCH'),
          500: serverError,
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create test actors with tokens',
        description:
          'Unauthenticated and rate-limited. The route exists only when EVAL_HOOK_ENABLED=true; otherwise it returns 404.',
        requestBody: body('EvalActors', { riders: 10, restaurants: 5, customers: 10, near: point, rider_capacity: 2 }),
        responses: {
          201: ok('Actors created', 'EvalResult'),
          400: badRequest,
          404: error('NOT_FOUND'),
          413: tooLarge,
          500: serverError,
        },
      },
    },
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Coordinates: object({ lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } }),
      RegisterCustomer: object(account),
      RegisterRestaurant: object({ ...account, location: ref('Coordinates') }),
      RegisterRider: object({ ...account, capacity: { ...integer(1, 10), default: 1 } }, ['email', 'password', 'name']),
      Login: object({ email: account.email, password: { type: 'string', minLength: 1, maxLength: 200 } }),
      Registration: object({
        id: { ...uuid, description: 'Profile id (customer, restaurant or rider), not the user id' },
        role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER'] },
        token: { type: 'string' },
      }),
      Session: object({ token: { type: 'string' }, role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] } }),
      OrderItem: object({ name: name(200), quantity: integer(1, 100), price: integer(1, 100000) }),
      CreateOrder: object({
        restaurantId: uuid,
        deliveryLocation: ref('Coordinates'),
        items: { type: 'array', minItems: 1, maxItems: 50, items: ref('OrderItem') },
      }),
      OrderStatus: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
      UpdateStatus: object({ status: ref('OrderStatus') }),
      Order: object({
        id: uuid, status: ref('OrderStatus'), total: { type: 'integer' }, restaurantId: uuid,
        createdAt: { type: 'string', format: 'date-time' },
      }),
      OrderDetail: {
        type: 'object',
        properties: {
          id: uuid,
          status: ref('OrderStatus'),
          total: { type: 'integer' },
          restaurantId: uuid,
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
          dispatchStatus: { type: 'string' },
          paymentStatus: { type: 'string', nullable: true },
          assignedRider: { type: 'object', nullable: true },
          items: { type: 'array', items: { type: 'object' } },
          timestamps: { type: 'object' },
          history: { type: 'array', items: { type: 'object' } },
        },
      },
      RiderLocation: object(
        {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          isAvailable: { type: 'boolean' },
        },
        ['lat', 'lng'],
      ),
      RiderLocationResult: object({
        riderId: uuid,
        location: ref('Coordinates'),
        isOnline: { type: 'boolean' },
        isAvailable: { type: 'boolean' },
        updatedAt: { type: 'string', format: 'date-time' },
      }),
      RiderOffersResponse: object({
        offers: {
          type: 'array',
          items: object({
            offer_id: uuid,
            order_id: uuid,
          }),
        },
      }),
      AcceptOfferResult: object({
        assigned: { type: 'boolean' },
        order_id: uuid,
        rider_id: uuid,
        offer_id: uuid,
        assigned_at: { type: 'string', format: 'date-time' },
      }),
      RejectOfferResult: object({
        rejected: { type: 'boolean' },
        order_id: uuid,
        offer_id: uuid,
      }),
      SupportAsk: object(
        {
          orderId: uuid,
          question: name(500),
        },
        ['question'],
      ),
      SupportResponse: {
        type: 'object',
        properties: {
          answer: { type: 'string' },
          order_id: { type: 'string', format: 'uuid', nullable: true },
          status: { type: 'string', nullable: true },
          delay_reason: { type: 'string' },
          is_delayed: { type: 'boolean' },
          eta: { type: 'object', nullable: true },
          rider_location: { type: 'object', nullable: true },
          tools_used: { type: 'array', items: { type: 'string' } },
          grounded: { type: 'boolean' },
        },
      },
      WebhookEvent: {
        type: 'object',
        required: ['id', 'type'],
        properties: {
          id: name(255),
          type: name(100),
          data: {
            type: 'object',
            description: 'Required for payment.succeeded',
            properties: { order_id: uuid, amount: integer(1, 2147483647) },
          },
        },
      },
      WebhookReceipt: object(
        {
          received: { type: 'boolean' },
          duplicate: { type: 'boolean' },
          ignored: { type: 'boolean' },
          duplicatePayment: { type: 'boolean' },
        },
        ['received'],
      ),
      EvalActors: object({
        riders: integer(0, 200), restaurants: integer(0, 200), customers: integer(0, 200),
        near: ref('Coordinates'), rider_capacity: integer(1, 10),
      }),
      EvalActor: object({ id: uuid, token: { type: 'string' } }),
      EvalRider: object({ id: uuid, token: { type: 'string' }, capacity: integer(1, 10) }),
      EvalResult: object({
        riders: { type: 'array', items: ref('EvalRider') },
        restaurants: { type: 'array', items: ref('EvalActor') },
        customers: { type: 'array', items: ref('EvalActor') },
      }),
      Health: object({
        status: { type: 'string', enum: ['ok', 'degraded'] },
        postgres: { type: 'string', enum: ['up', 'down'] },
        redis: { type: 'string', enum: ['up', 'down'] },
      }),
      DispatchStatus: object({
        surgeMultiplier: { type: 'number' },
        surgeLevel: { type: 'string', enum: ['NORMAL', 'MODERATE', 'HIGH', 'CRITICAL'] },
        demandReadyUnassigned: { type: 'integer' },
        supplyFreeRiders: { type: 'integer' },
        demandSupplyRatio: { type: 'number' },
        effectiveRadiusKm: { type: 'number' },
        batchingBoostActive: { type: 'boolean' },
        activeBatchedRiders: { type: 'integer' },
        computedAt: { type: 'string', format: 'date-time' },
      }),
      Error: object({
        error: {
          type: 'object',
          required: ['code', 'message'],
          properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} },
        },
      }),
    },
  },
};
