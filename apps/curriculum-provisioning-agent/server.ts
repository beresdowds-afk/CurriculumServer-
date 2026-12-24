import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response
} from 'express';

export const CIPA_SERVICE_NAME = 'curriculum-provisioning-agent';
export const CIPA_API_PREFIX = '/api/v1/agent';

export function createCipaApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-correlation-id'];

    const correlationId =
      typeof incoming === 'string' &&
      /^[A-Za-z0-9._:-]{1,128}$/.test(incoming)
        ? incoming
        : randomUUID();

    res.setHeader('X-Correlation-Id', correlationId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');

    next();
  });

  const liveness = (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      service: CIPA_SERVICE_NAME,
      status: 'alive',
      timestamp: new Date().toISOString()
    });
  };

  app.get('/healthz', liveness);
  app.get('/health', liveness);

  // No durable persistence, trusted MFA verifier, independent PIAM
  // or authenticated provisioning execution adapter is operational.
  // Therefore CIPA deliberately remains unavailable for operations.
  app.get('/readyz', (_req: Request, res: Response) => {
    res.status(503).json({
      ready: false,
      service: CIPA_SERVICE_NAME,
      status: 'not_ready',
      timestamp: new Date().toISOString()
    });
  });

  // This gate intentionally covers every CIPA operational endpoint.
  // No client-provided identity, approval token or prompt can bypass it.
  app.use(CIPA_API_PREFIX, (req: Request, res: Response) => {
    res.status(503).json({
      success: false,
      errorCode: 'CIPA_DEPENDENCIES_UNAVAILABLE',
      error: 'CIPA provisioning operations are unavailable until trusted authentication, durable persistence, independent PIAM controls and verified execution adapters are configured.',
      correlationId: res.getHeader('X-Correlation-Id')
    });
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      success: false,
      errorCode: 'CIPA_ROUTE_NOT_FOUND',
      error: 'Requested CIPA endpoint does not exist.'
    });
  });

  app.use((
    err: unknown,
    _req: Request,
    res: Response,
    _next: NextFunction
  ) => {
    const parserError = err as {
      type?: unknown;
      status?: unknown;
    };

    if (
      parserError?.type === 'entity.parse.failed' ||
      parserError?.status === 400
    ) {
      res.status(400).json({
        success: false,
        errorCode: 'CIPA_INVALID_JSON',
        error: 'Request body contains invalid JSON.'
      });
      return;
    }

    if (
      parserError?.type === 'entity.too.large' ||
      parserError?.status === 413
    ) {
      res.status(413).json({
        success: false,
        errorCode: 'CIPA_PAYLOAD_TOO_LARGE',
        error: 'Request body exceeds the permitted size.'
      });
      return;
    }

    res.status(500).json({
      success: false,
      errorCode: 'CIPA_INTERNAL_ERROR',
      error: 'An internal CIPA error occurred.'
    });
  });

  return app;
}

export async function startCipaServer(): Promise<{
  app: Express;
  server: Server;
}> {
  const app = createCipaApp();
  const port = Number(process.env.PORT || 8080);

  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(port, '0.0.0.0', () => resolve(instance));
    instance.on('error', reject);
  });

  console.log(JSON.stringify({
    service: CIPA_SERVICE_NAME,
    event: 'cipa_server_listening',
    port,
    timestamp: new Date().toISOString()
  }));

  let shuttingDown = false;

  const handleSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(JSON.stringify({
      service: CIPA_SERVICE_NAME,
      event: 'cipa_shutdown_started',
      signal,
      timestamp: new Date().toISOString()
    }));

    server.close(error => {
      if (error) {
        console.error(JSON.stringify({
          service: CIPA_SERVICE_NAME,
          event: 'cipa_shutdown_error',
          error: error.message
        }));
        process.exitCode = 1;
        return;
      }

      console.log(JSON.stringify({
        service: CIPA_SERVICE_NAME,
        event: 'cipa_shutdown_complete',
        signal,
        timestamp: new Date().toISOString()
      }));
    });
  };

  process.once('SIGTERM', () => handleSignal('SIGTERM'));
  process.once('SIGINT', () => handleSignal('SIGINT'));

  return { app, server };
}

const isDirectExecution =
  typeof require !== 'undefined' &&
  typeof module !== 'undefined' &&
  require.main === module;

if (isDirectExecution) {
  void startCipaServer().catch(error => {
    console.error(JSON.stringify({
      service: CIPA_SERVICE_NAME,
      event: 'cipa_boot_failed',
      error: error instanceof Error ? error.message : 'Unexpected startup error',
      timestamp: new Date().toISOString()
    }));

    process.exitCode = 1;
  });
}
