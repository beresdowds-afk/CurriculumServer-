import type { NextFunction, Request, Response } from 'express';
import { DurablePersistenceUnavailableError } from './durablePersistenceGuard';

export const SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE =
  'Durable persistence is temporarily unavailable. This operation requires a configured durable storage backend.';

export const SAFE_INTERNAL_ERROR_CLIENT_MESSAGE =
  'An unexpected internal server error occurred.';

export interface DurablePersistenceErrorBody {
  success: false;
  code: 'DURABLE_PERSISTENCE_UNAVAILABLE';
  error: string;
  correlationId?: string;
  timestamp?: string;
}

export function isDurablePersistenceUnavailableError(
  err: unknown
): err is DurablePersistenceUnavailableError {
  if (err instanceof DurablePersistenceUnavailableError) {
    return true;
  }
  if (typeof err === 'object' && err !== null) {
    const candidate = err as { code?: unknown; httpStatus?: unknown };
    return (
      candidate.code === 'DURABLE_PERSISTENCE_UNAVAILABLE' &&
      candidate.httpStatus === 503
    );
  }
  return false;
}

export function buildDurablePersistenceErrorPayload(
  req?: Request,
  includeTimestamp = false
): DurablePersistenceErrorBody {
  const payload: DurablePersistenceErrorBody = {
    success: false,
    code: 'DURABLE_PERSISTENCE_UNAVAILABLE',
    error: SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE
  };
  if (req?.correlationId) {
    payload.correlationId = req.correlationId;
  }
  if (includeTimestamp) {
    payload.timestamp = new Date().toISOString();
  }
  return payload;
}

/**
 * Responds with HTTP 503 (`DURABLE_PERSISTENCE_UNAVAILABLE`) using a safe client
 * payload that never exposes internal container filesystem paths, stack traces,
 * or environment secrets.
 */
export function sendDurablePersistenceUnavailable(
  res: Response,
  err: DurablePersistenceUnavailableError,
  options?: { req?: Request; includeTimestamp?: boolean }
): void {
  const component = err.component || 'PersistenceGuard';
  const correlationSuffix = options?.req?.correlationId
    ? ` [correlationId=${options.req.correlationId}]`
    : '';
  console.warn(
    `[DurablePersistenceGuard] Rejected non-durable write in production for component=${component}${correlationSuffix}`
  );
  res
    .status(503)
    .json(buildDurablePersistenceErrorPayload(options?.req, options?.includeTimestamp));
}

export interface HandleRouteErrorOptions {
  req?: Request;
  fallbackStatus?: number;
  fallbackCode?: string;
  fallbackMessage?: string;
  exposeClientErrorMessage?: boolean;
  includeTimestamp?: boolean;
}

/**
 * Central HTTP route error mapper ensuring:
 * - DurablePersistenceUnavailableError always maps to HTTP 503 with safe copy.
 * - Domain 4xx validation/auth/authz/not-found/conflict errors preserve accurate status.
 * - Unexpected 500 internal errors never leak stack traces or internal file paths.
 */
export function handleRouteError(
  res: Response,
  err: unknown,
  options: HandleRouteErrorOptions = {}
): void {
  if (isDurablePersistenceUnavailableError(err)) {
    sendDurablePersistenceUnavailable(res, err, {
      req: options.req,
      includeTimestamp: options.includeTimestamp
    });
    return;
  }

  const fallbackStatus = options.fallbackStatus ?? 500;
  const rawMessage = err instanceof Error ? err.message : '';

  if (fallbackStatus >= 500) {
    const correlationSuffix = options.req?.correlationId
      ? ` [correlationId=${options.req.correlationId}]`
      : '';
    console.error(
      `[RouteError] Internal server error${correlationSuffix}: ${rawMessage || 'Unknown error'}`
    );
    const body: Record<string, unknown> = {
      success: false,
      code: options.fallbackCode || 'INTERNAL_SERVER_ERROR',
      error: options.fallbackMessage || SAFE_INTERNAL_ERROR_CLIENT_MESSAGE
    };
    if (options.req?.correlationId) {
      body.correlationId = options.req.correlationId;
    }
    if (options.includeTimestamp) {
      body.timestamp = new Date().toISOString();
    }
    res.status(fallbackStatus).json(body);
    return;
  }

  const safeClientMessage =
    options.exposeClientErrorMessage !== false && rawMessage
      ? sanitizeClientErrorMessage(rawMessage, options.fallbackMessage || 'Request could not be completed.')
      : options.fallbackMessage || 'Request could not be completed.';

  const body: Record<string, unknown> = {
    success: false,
    code: options.fallbackCode || 'REQUEST_ERROR',
    error: safeClientMessage
  };
  if (options.req?.correlationId) {
    body.correlationId = options.req.correlationId;
  }
  if (options.includeTimestamp) {
    body.timestamp = new Date().toISOString();
  }
  res.status(fallbackStatus).json(body);
}

/**
 * Strips accidental stack frames or absolute container paths from error messages
 * before returning them to HTTP clients.
 */
export function sanitizeClientErrorMessage(message: string, fallback: string): string {
  const firstLine = message.split(/\r?\n/)[0]?.trim() || '';
  if (!firstLine) return fallback;
  // Never leak stack frames or server filesystem paths to clients
  if (/\s+at\s+\S+\s+\(/.test(firstLine) || /(?:\/app\/|\/tmp\/|\/var\/|\/usr\/|\/home\/|[A-Za-z]:\\)/.test(firstLine)) {
    return fallback;
  }
  return firstLine;
}

/**
 * Express global error-handling middleware so even uncaught synchronous/async
 * DurablePersistenceUnavailableError throws map consistently to HTTP 503, and
 * unexpected internal errors return safe HTTP 500 responses without stack leaks.
 */
export function expressGlobalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (isDurablePersistenceUnavailableError(err)) {
    sendDurablePersistenceUnavailable(res, err, { req, includeTimestamp: true });
    return;
  }
  // Preserve Express body-parser SyntaxError (malformed JSON -> 400)
  if (
    err instanceof SyntaxError &&
    typeof (err as SyntaxError & { status?: number }).status === 'number' &&
    (err as SyntaxError & { status?: number }).status === 400
  ) {
    res.status(400).json({
      success: false,
      code: 'INVALID_JSON_PAYLOAD',
      error: 'Malformed JSON request body.',
      correlationId: req.correlationId
    });
    return;
  }
  handleRouteError(res, err, {
    req,
    fallbackStatus: 500,
    fallbackCode: 'INTERNAL_SERVER_ERROR',
    fallbackMessage: SAFE_INTERNAL_ERROR_CLIENT_MESSAGE,
    includeTimestamp: true
  });
}
