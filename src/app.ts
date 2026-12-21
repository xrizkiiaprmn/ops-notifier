import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { describeError } from './errors.js';
import { createApiRouter, createBearerAuth, createRateLimiter, requestLogger, type RoutesDeps } from './routes.js';

export type AppDeps = RoutesDeps;

/**
 * Builds the Express app. Middleware order matters:
 *   /health (public) -> Bearer auth -> request log -> rate limit -> JSON body -> routes
 */
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  if (deps.config.trustProxy > 0) {
    app.set('trust proxy', deps.config.trustProxy);
  }

  // Liveness probe only: no auth, no rate limit, no logging.
  app.get('/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // Every other endpoint requires Authorization: Bearer <API_TOKEN>.
  // The request logger runs before auth so rejected (401) calls are visible in
  // the logs as warnings (method/path/status only, never the token).
  app.use(requestLogger(deps.logger));
  app.use(createBearerAuth(deps.config.apiToken));
  app.use(createRateLimiter(deps.config));
  app.use(express.json({ limit: '100kb' }));
  app.use(createApiRouter(deps));

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found' });
  });

  // Central error handler: keeps responses JSON and logs no request bodies.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const type = typeof err === 'object' && err !== null && 'type' in err ? (err as { type?: unknown }).type : undefined;
    const status = typeof err === 'object' && err !== null && 'status' in err ? (err as { status?: unknown }).status : undefined;

    if (type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid_json' });
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json({ error: 'payload_too_large' });
      return;
    }
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: 'bad_request' });
      return;
    }

    deps.logger.error({ err: describeError(err) }, 'unhandled error');
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
