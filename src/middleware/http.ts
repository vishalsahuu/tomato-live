import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import type { ZodTypeAny, z } from 'zod';
import { ZodError } from 'zod';
import { logger } from '../config/logger';
import { AppError, clientError, loggable } from '../lib/errors';

export const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

export function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  return schema.parse(value);
}

export const notFound: RequestHandler = (_req, _res, next) => next(new AppError(404, 'NOT_FOUND', 'Route not found'));

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  let error = err instanceof AppError ? err : clientError(err);
  if (err instanceof ZodError) error = new AppError(400, 'VALIDATION_ERROR', 'Invalid request', err.issues);
  if (!error) {
    logger.error({ err: loggable(err) }, 'unhandled error');
    error = new AppError(500, 'INTERNAL_ERROR', 'Internal server error');
  }
  res.status(error.status).json({ error: { code: error.code, message: error.message, details: error.details } });
};
