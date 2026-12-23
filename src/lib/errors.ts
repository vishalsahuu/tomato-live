export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

/**
 * Drizzle wraps driver errors in one whose message and fields repeat the query parameters, which can
 * include password hashes. Log or print the underlying driver error instead.
 */
export function loggable(err: unknown): unknown {
  const e = (err ?? {}) as { query?: unknown; params?: unknown; cause?: unknown };
  return typeof e.query === 'string' && Array.isArray(e.params) ? (e.cause ?? new Error('Database query failed')) : err;
}

/** Body-parser and router errors carry their own 4xx status; keep it instead of reporting a 500. */
export function clientError(err: unknown): AppError | undefined {
  const e = (err ?? {}) as { status?: unknown; type?: unknown };
  if (typeof e.status !== 'number' || e.status < 400 || e.status > 499) return undefined;
  if (e.type === 'entity.parse.failed') return new AppError(400, 'INVALID_JSON', 'Malformed JSON');
  if (e.type === 'entity.too.large') return new AppError(413, 'PAYLOAD_TOO_LARGE', 'Body too large');
  return new AppError(e.status, 'BAD_REQUEST', 'Request could not be processed');
}
