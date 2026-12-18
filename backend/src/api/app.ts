import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z, ZodError } from 'zod';
import type { Deps } from '../ports/ports.js';
import type { Services } from '../container.js';
import { AppError, errMsg, withTimeout } from '../util.js';

declare module 'express-serve-static-core' {
  interface Request { userId?: string; isService?: boolean }
}

const userId = z.string().min(1).max(128);
const sessionIdParam = z.object({ id: z.string().uuid() });
const createBody = z.object({ userAId: userId, userBId: userId });
const idempotencyKey = z.string().min(8).max(128);

export interface AppOpts {
  /** Extra readiness probes (e.g. redis). */
  readiness?: Record<string, () => Promise<void>>;
  /** Disable rate limiting in tests that hammer endpoints. */
  rateLimits?: boolean;
}

export function createApp(d: Deps, svc: Services, opts: AppOpts = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', d.cfg.trustProxyHops);
  const handle = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => { fn(req, res).catch(next); };

  // ---------- LiveKit webhook: raw body (signature covers exact bytes), no CORS, no user auth ----------
  app.post('/livekit/webhook', express.raw({ type: () => true, limit: '1mb' }), handle(async (req, res) => {
    let ev;
    try {
      ev = await d.lk.parseWebhook((req.body as Buffer).toString('utf8'), req.get('authorization') ?? undefined);
    } catch (e) {
      d.log.warn({ err: errMsg(e) }, 'webhook rejected: bad signature');
      throw new AppError(401, 'BAD_SIGNATURE');
    }
    // Do NOT process inline: enqueue and 200 fast. jobId = event id => LiveKit retries/duplicates collapse in the queue too.
    await d.sched.enqueue('process-webhook', `wh-${ev.id}`, { event: ev });
    d.metrics.inc('webhooks_received_total');
    res.status(200).json({ ok: true });
  }));

  // ---------- health ----------
  app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
  app.get('/readyz', handle(async (_req, res) => {
    const checks: Record<string, () => Promise<unknown>> = {
      db: () => d.db.query('SELECT 1'), livekit: () => d.lk.ping(), storage: () => d.storage.ping(), ...opts.readiness,
    };
    const out: Record<string, string> = {};
    await Promise.all(Object.entries(checks).map(async ([k, f]) => {
      try { await withTimeout(f(), 3000, k); out[k] = 'ok'; } catch (e) { out[k] = `fail: ${errMsg(e)}`; }
    }));
    const ok = Object.values(out).every((v) => v === 'ok');
    res.status(ok ? 200 : 503).json({ ok, checks: out });
  }));
  app.get('/metrics', (req, res) => {
    if (d.cfg.metricsToken && req.get('x-metrics-token') !== d.cfg.metricsToken) { res.status(401).end(); return; }
    res.type('text/plain').send(d.metrics.render());
  });

  // ---------- everything below: CORS (allow-list), security headers, JSON ----------
  app.use(helmet());
  app.use(cors({
    origin: (origin, cb) => cb(null, !origin || d.cfg.corsOrigins.includes(origin)), // no origin = server-to-server / curl
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key'], maxAge: 600,
  }));
  app.use(express.json({ limit: '10kb' }));
  // sendBeacon cannot set headers; it posts text/plain to avoid a CORS preflight.
  app.use(express.text({ type: 'text/plain', limit: '2kb' }));

  const limitOn = opts.rateLimits !== false;
  const noop: RequestHandler = (_q, _s, n) => n();
  const ipLimiter = (perMin: number): RequestHandler => limitOn
    ? rateLimit({ windowMs: 60_000, limit: perMin * 5, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'RATE_LIMITED' } } }) : noop;
  const userLimiter = (perMin: number): RequestHandler => limitOn
    ? rateLimit({ windowMs: 60_000, limit: perMin, standardHeaders: true, legacyHeaders: false,
        keyGenerator: (req) => `u:${req.userId ?? 'anon'}`, validate: { keyGeneratorIpFallback: false }, message: { error: { code: 'RATE_LIMITED' } } }) : noop;

  const auth: RequestHandler = (req, _res, next) => {
    const h = req.get('authorization') ?? '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : '';
    try {
      const c = jwt.verify(t, d.cfg.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
      if (typeof c.sub !== 'string' || !c.sub) throw new Error('no sub');
      req.userId = c.sub;
      req.isService = c.role === 'service';
      next();
    } catch { next(new AppError(401, 'UNAUTHENTICATED')); }
  };

  // ---------- routes ----------
  app.post('/sessions', ipLimiter(d.cfg.rateLimit.createPerMin), auth, userLimiter(d.cfg.rateLimit.createPerMin), handle(async (req, res) => {
    const body = createBody.parse(req.body);
    const key = req.get('idempotency-key');
    const ik = key ? idempotencyKey.parse(key) : undefined;
    const { session, created } = await svc.sessions.create({ requesterId: req.userId!, isService: !!req.isService, ...body, idempotencyKey: ik });
    res.status(created ? 201 : 200).json(await svc.sessions.get(session.id, req.isService && ![session.userAId, session.userBId].includes(req.userId!) ? session.userAId : req.userId!));
  }));

  app.post('/sessions/:id/consent', auth, handle(async (req, res) => {
    const { id } = sessionIdParam.parse(req.params);
    await svc.sessions.consent(id, req.userId!);
    res.json({ ok: true });
  }));

  app.post('/sessions/:id/token', ipLimiter(d.cfg.rateLimit.tokenPerMin), auth, userLimiter(d.cfg.rateLimit.tokenPerMin), handle(async (req, res) => {
    const { id } = sessionIdParam.parse(req.params);
    res.json(await svc.sessions.issueToken(id, req.userId!));
  }));

  app.get('/sessions/:id', auth, handle(async (req, res) => {
    const { id } = sessionIdParam.parse(req.params);
    res.json(await svc.sessions.get(id, req.userId!));
  }));

  // Leave: Authorization header OR a short-lived leaveToken in the body (sendBeacon on tab close).
  app.post('/sessions/:id/leave', handle(async (req, res) => {
    const { id } = sessionIdParam.parse(req.params);
    let uid: string | undefined;
    const h = req.get('authorization');
    if (h?.startsWith('Bearer ')) {
      try { uid = (jwt.verify(h.slice(7), d.cfg.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload).sub; } catch { /* fallthrough */ }
    } else {
      let raw: unknown = req.body;
      if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = {}; } }
      const lt = (raw as { leaveToken?: unknown })?.leaveToken;
      if (typeof lt === 'string') {
        try {
          const c = jwt.verify(lt, d.cfg.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
          if (c.scope === 'leave' && c.sid === id) uid = c.uid as string;
        } catch { /* fallthrough */ }
      }
    }
    if (!uid) throw new AppError(401, 'UNAUTHENTICATED');
    res.json(await svc.sessions.leave(id, uid));
  }));

  app.get('/sessions/:id/recording', auth, handle(async (req, res) => {
    const { id } = sessionIdParam.parse(req.params);
    res.json({ recordings: await svc.sessions.recordingUrls(id, req.userId!) });
  }));
  app.delete('/sessions/:id/recording', auth, handle(async (req, res) => {
    const { id } = sessionIdParam.parse(req.params);
    res.json({ deleted: await svc.sessions.deleteRecordings(id, req.userId!) });
  }));

  // ---------- errors ----------
  app.use((_req, res) => { res.status(404).json({ error: { code: 'NOT_FOUND' } }); });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) { res.status(err.status).json({ error: { code: err.code, message: err.message } }); return; }
    if (err instanceof ZodError) { res.status(400).json({ error: { code: 'INVALID_INPUT', details: err.issues } }); return; }
    if ((err as { type?: string })?.type === 'entity.parse.failed') { res.status(400).json({ error: { code: 'INVALID_JSON' } }); return; }
    d.log.error({ err: errMsg(err) }, 'unhandled error');
    res.status(500).json({ error: { code: 'INTERNAL' } });
  });
  return app;
}
