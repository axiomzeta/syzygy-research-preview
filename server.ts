import express, { Request, Response, NextFunction } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import cookieParser from 'cookie-parser';
import Stripe from 'stripe';
import { runDeterministicBenchmark, runOutOfSampleTelemetryBenchmark } from './src/engine/benchmarks';
import {
  provisionSubscriber,
  getSubscriberByKey,
  getActiveKeyForEmail,
  setSubscriptionStatus,
  createSession,
  getSession,
  destroySession,
} from './server/auth';
import { loginPage, welcomePage } from './server/pages';

// appDir: directory containing this module.
// - Production: esbuild bundles to dist/server.cjs (CJS) — import.meta.url is
//   undefined there, but the native __dirname already points at dist/.
// - Dev: tsx runs server.ts as ESM from the repo root — derive from import.meta.url.
const appDir: string = (() => {
  try {
    if (typeof __dirname !== 'undefined' && __dirname) return __dirname;
  } catch {
    /* ESM has no __dirname global — fall through */
  }
  return path.dirname(fileURLToPath(import.meta.url));
})();

// Approved host destinations for proxy (SSRF protection & access governance)
const DEFAULT_APPROVED_HOSTS = [
  'localhost',
  '127.0.0.1',
  'prometheus',
  'otel-collector',
  'telemetry.internal',
  'monitoring.internal',
];

function getApprovedHosts(): string[] {
  const envHosts = process.env.APPROVED_TELEMETRY_HOSTS;
  if (envHosts) {
    return envHosts.split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  }
  return DEFAULT_APPROVED_HOSTS;
}

function isHostApproved(targetUrlStr: string): { approved: boolean; error?: string; url?: URL } {
  try {
    const parsed = new URL(targetUrlStr);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { approved: false, error: 'Only http and https protocols are permitted' };
    }

    const hostname = parsed.hostname.toLowerCase();

    // Block cloud metadata & link-local addresses
    if (
      hostname === '169.254.169.254' ||
      hostname.startsWith('169.254.') ||
      hostname === 'metadata.google.internal' ||
      hostname === '0.0.0.0'
    ) {
      return { approved: false, error: 'Access to cloud metadata and link-local destinations is forbidden' };
    }

    const approvedList = getApprovedHosts();
    const isExplicitlyApproved = approvedList.some(approved => {
      if (approved.startsWith('*.')) {
        return hostname.endsWith(approved.slice(1));
      }
      return hostname === approved || hostname.endsWith(`.${approved}`);
    });

    if (!isExplicitlyApproved && process.env.ALLOW_ALL_TELEMETRY_HOSTS !== 'true') {
      return {
        approved: false,
        error: `Host '${hostname}' is not in the approved telemetry destinations list. Approved hosts: ${approvedList.join(', ')}`,
      };
    }

    return { approved: true, url: parsed };
  } catch (err: any) {
    return { approved: false, error: `Invalid target URL: ${err.message}` };
  }
}

// In-memory ring buffer for recent ingested telemetry
interface RecentTelemetryRecord {
  receivedAtMs: number;
  source: string;
  sampleCount: number;
  data: any;
}
const recentTelemetryBuffer: RecentTelemetryRecord[] = [];
const MAX_RECENT_BUFFER = 50;

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
  const APP_URL = (process.env.APP_URL || '').replace(/\/$/, '');
  const PRICE_ID = process.env.STRIPE_PRICE_ID || '';

  // ── Stripe webhook (raw body; must precede express.json) ──────────────
  app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req: Request, res: Response) => {
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
      return res.status(503).json({ error: 'webhook not configured' });
    }
    const sig = req.headers['stripe-signature'] as string;
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
    } catch {
      return res.status(400).send('invalid signature');
    }
    try {
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object as Stripe.Checkout.Session;
        const email = session.customer_details?.email || (session as any).customer_email || '';
        const customerId = typeof session.customer === 'string' ? session.customer : null;
        const subscriptionId = typeof session.subscription === 'string' ? session.subscription : null;
        if (email) {
          provisionSubscriber(email, customerId, subscriptionId);
          console.log(`[stripe] provisioned subscriber key for ${email}`);
        }
      } else if (event.type === 'customer.subscription.deleted') {
        const sub = event.data.object as Stripe.Subscription;
        setSubscriptionStatus(sub.id, 'cancelled');
        console.log(`[stripe] subscription ${sub.id} cancelled; key deactivated`);
      } else if (event.type === 'customer.subscription.updated') {
        const sub = event.data.object as Stripe.Subscription;
        if (sub.status !== 'active' && sub.status !== 'trialing') {
          setSubscriptionStatus(sub.id, 'cancelled');
          console.log(`[stripe] subscription ${sub.id} -> ${sub.status}; key deactivated`);
        }
      }
    } catch (err: any) {
      console.error('[stripe] webhook handler error:', err.message);
      return res.status(500).json({ error: 'handler failed' });
    }
    res.json({ received: true });
  });

  app.use(cookieParser());
  // Strict payload size limit (256KB) to prevent memory exhaustion / DoS
  app.use(express.json({ limit: '256kb' }));

  // Request timestamp header
  app.use((_req, res, next) => {
    res.setHeader('X-HRM-Bridge-Version', '4.1');
    next();
  });

  // Health check endpoint
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'healthy',
      version: 'HRM 4.1',
      engine: 'Helical Recursive Manifold',
      serverTimeMs: Date.now(),
    });
  });

  // ── Public: login, welcome, auth, checkout ─────────────────────────────
  app.get('/login', (req: Request, res: Response) => {
    if (getSession(req.cookies?.syz_session)) return res.redirect('/');
    res.send(loginPage(req.query.cancelled === '1'));
  });

  app.get('/welcome', async (req: Request, res: Response) => {
    const sessionId = req.query.session_id as string;
    if (!stripe || !sessionId) return res.redirect('/login');
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const email = session.customer_details?.email || (session as any).customer_email || '';
      const key = email ? getActiveKeyForEmail(email) : null;
      res.send(welcomePage(email || 'researcher', key));
    } catch {
      res.redirect('/login');
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const { email, key } = req.body || {};
    if (!email || !key) return res.status(400).json({ ok: false, error: 'Email and subscriber key are required.' });
    const sub = getSubscriberByKey(String(key).trim());
    if (!sub || sub.status !== 'active' || sub.email !== String(email).trim().toLowerCase()) {
      return res.status(401).json({ ok: false, error: 'Invalid email or subscriber key.' });
    }
    // Live re-verification against Stripe (covers missed cancellation webhooks)
    if (stripe && sub.stripe_subscription_id) {
      try {
        const stripeSub = await stripe.subscriptions.retrieve(sub.stripe_subscription_id);
        if (stripeSub.status !== 'active' && stripeSub.status !== 'trialing') {
          setSubscriptionStatus(sub.stripe_subscription_id, 'cancelled');
          return res.status(403).json({ ok: false, error: 'This subscription is no longer active.' });
        }
      } catch {
        /* Stripe unreachable — trust the local record */
      }
    }
    const token = createSession(sub.key, sub.email);
    res.cookie('syz_session', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 24 * 3600 * 1000,
      path: '/',
    });
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    destroySession(req.cookies?.syz_session);
    res.clearCookie('syz_session', { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req: Request, res: Response) => {
    const s = getSession(req.cookies?.syz_session);
    if (!s) return res.status(401).json({ ok: false });
    res.json({ ok: true, email: s.email });
  });

  app.post('/api/checkout', async (_req: Request, res: Response) => {
    if (!stripe || !PRICE_ID || !APP_URL) {
      return res.status(503).json({ error: 'Checkout is not configured yet.' });
    }
    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        line_items: [{ price: PRICE_ID, quantity: 1 }],
        success_url: `${APP_URL}/welcome?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${APP_URL}/login?cancelled=1`,
      });
      res.json({ url: session.url });
    } catch (err: any) {
      console.error('[stripe] checkout error:', err.message);
      res.status(500).json({ error: 'Could not start checkout.' });
    }
  });

  // ── Subscriber gate: every route below requires a valid session ────────
  // (Use-only access: the app and its APIs are unreachable without login,
  // so the code and engine never leave this server.)
  const requireSubscriber = (req: Request, res: Response, next: NextFunction) => {
    if (getSession(req.cookies?.syz_session)) return next();
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({
        success: false,
        code: 'SUBSCRIPTION_REQUIRED',
        error: 'An active Syzygy research subscription is required.',
      });
    }
    return res.redirect('/login');
  };
  app.use(requireSubscriber);

  // Telemetry Health and Security Governance Endpoint
  app.get('/api/telemetry/health', (_req: Request, res: Response) => {    return res.json({
      status: 'operational',
      bridgeSecurity: 'strict',
      approvedHosts: getApprovedHosts(),
      payloadLimit: '256kb',
      timeoutMs: 5000,
      recentBufferedTraces: recentTelemetryBuffer.length,
      serverTimeMs: Date.now(),
    });
  });

  // GET Recent Telemetry
  app.get('/api/telemetry/recent', (_req: Request, res: Response) => {
    return res.json({
      success: true,
      count: recentTelemetryBuffer.length,
      recent: recentTelemetryBuffer.slice(-10),
    });
  });

  // In-memory Rate Limiter
  const ipRateLimits = new Map<string, { count: number; resetAt: number }>();
  const rateLimiterMiddleware = (req: Request, res: Response, next: () => void) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const windowMs = 60000; // 1 minute
    const maxRequests = 120; // 120 req/min

    const record = ipRateLimits.get(ip);
    if (!record || now > record.resetAt) {
      ipRateLimits.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }

    record.count++;
    if (record.count > maxRequests) {
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        error: `Rate limit of ${maxRequests} req/min exceeded for client ${ip}`,
        retryAfterSec: Math.ceil((record.resetAt - now) / 1000),
        timestamp: Date.now(),
      });
    }
    return next();
  };

  // Telemetry Auth Guard
  const telemetryAuthGuard = (req: Request, res: Response, next: () => void) => {
    const requiredKey = process.env.TELEMETRY_API_KEY;
    if (!requiredKey) return next();

    const authHeader = req.headers.authorization || (req.headers['x-api-key'] as string);
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token || token !== requiredKey) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED_INGESTION',
        error: 'Valid API key or bearer token required for telemetry access',
        timestamp: Date.now(),
      });
    }
    return next();
  };

  // Direct Ingestion Endpoint for OpenTelemetry OTLP Collectors (POST /api/telemetry/otlp)
  app.post('/api/telemetry/otlp', rateLimiterMiddleware, telemetryAuthGuard, (req: Request, res: Response) => {
    const payload = req.body;
    if (!payload || (!payload.resourceMetrics && !Array.isArray(payload))) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_OTLP_SCHEMA',
        error: 'Payload must contain standard OTLP resourceMetrics structure',
        timestamp: Date.now(),
      });
    }

    const sampleCount = payload.resourceMetrics ? payload.resourceMetrics.length : 1;
    recentTelemetryBuffer.push({
      receivedAtMs: Date.now(),
      source: 'otlp-ingest',
      sampleCount,
      data: payload,
    });
    if (recentTelemetryBuffer.length > MAX_RECENT_BUFFER) {
      recentTelemetryBuffer.shift();
    }

    return res.status(202).json({
      success: true,
      message: 'OTLP payload successfully ingested',
      samplesRecorded: sampleCount,
      timestamp: Date.now(),
    });
  });

  // Secured Telemetry Proxy Route
  // Protects against SSRF, redirects, injects server-held credentials, enforces timeouts and payload limits
  app.post('/api/telemetry/proxy', rateLimiterMiddleware, telemetryAuthGuard, async (req: Request, res: Response) => {
    const { targetUrl, bearerToken: clientToken, headers: customHeaders } = req.body || {};

    if (!targetUrl || typeof targetUrl !== 'string') {
      return res.status(400).json({
        success: false,
        code: 'MISSING_TARGET_URL',
        error: 'targetUrl string is required',
        timestamp: Date.now(),
      });
    }

    const check = isHostApproved(targetUrl);
    if (!check.approved) {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN_DESTINATION',
        error: check.error,
        timestamp: Date.now(),
      });
    }

    try {
      const forwardHeaders: Record<string, string> = {
        'Accept': 'application/json',
        ...customHeaders,
      };

      // Server-side credential priority: credentials stay outside browser bundles
      const serverSecret = process.env.TELEMETRY_BEARER_TOKEN || process.env.PROMETHEUS_AUTH_TOKEN;
      const effectiveToken = serverSecret || clientToken;
      if (effectiveToken) {
        forwardHeaders['Authorization'] = effectiveToken.startsWith('Bearer ')
          ? effectiveToken
          : `Bearer ${effectiveToken}`;
      }

      // Enforce strict 5000ms upstream timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      // Redirect-resistant upstream fetch
      let currentUrl = targetUrl;
      let upstreamResponse: any;
      let redirectCount = 0;
      const MAX_REDIRECTS = 3;

      while (true) {
        upstreamResponse = await fetch(currentUrl, {
          method: 'GET',
          headers: forwardHeaders,
          signal: controller.signal,
          redirect: 'manual',
        });

        // Intercept redirects and re-validate destination against approved hosts
        if ([301, 302, 303, 307, 308].includes(upstreamResponse.status)) {
          redirectCount++;
          if (redirectCount > MAX_REDIRECTS) {
            clearTimeout(timeoutId);
            return res.status(508).json({
              success: false,
              code: 'TOO_MANY_REDIRECTS',
              error: `Upstream redirect limit exceeded (${MAX_REDIRECTS})`,
              timestamp: Date.now(),
            });
          }

          const location = upstreamResponse.headers.get('location');
          if (!location) {
            clearTimeout(timeoutId);
            return res.status(502).json({
              success: false,
              code: 'INVALID_REDIRECT',
              error: 'Redirect response missing Location header',
              timestamp: Date.now(),
            });
          }

          const resolvedRedirect = new URL(location, currentUrl).toString();
          const redirectCheck = isHostApproved(resolvedRedirect);
          if (!redirectCheck.approved) {
            clearTimeout(timeoutId);
            return res.status(403).json({
              success: false,
              code: 'FORBIDDEN_REDIRECT_DESTINATION',
              error: `SSRF Guard: Redirect to unapproved host was blocked. Target: ${resolvedRedirect}. ${redirectCheck.error}`,
              timestamp: Date.now(),
            });
          }
          currentUrl = resolvedRedirect;
          continue;
        }
        break;
      }

      clearTimeout(timeoutId);

      if (!upstreamResponse.ok) {
        return res.status(upstreamResponse.status).json({
          success: false,
          code: 'UPSTREAM_HTTP_ERROR',
          error: `Upstream collector returned HTTP ${upstreamResponse.status}: ${upstreamResponse.statusText}`,
          timestamp: Date.now(),
        });
      }

      const data = await upstreamResponse.json();

      // Buffer successful telemetry trace
      recentTelemetryBuffer.push({
        receivedAtMs: Date.now(),
        source: targetUrl,
        sampleCount: data?.data?.result?.length || data?.resourceMetrics?.length || 1,
        data,
      });
      if (recentTelemetryBuffer.length > MAX_RECENT_BUFFER) {
        recentTelemetryBuffer.shift();
      }

      return res.status(200).json(data);
    } catch (err: any) {
      if (err.name === 'AbortError') {
        return res.status(504).json({
          success: false,
          code: 'GATEWAY_TIMEOUT',
          error: 'Telemetry upstream connection timed out after 5000ms',
          timestamp: Date.now(),
        });
      }
      return res.status(502).json({
        success: false,
        code: 'PROXY_FETCH_FAILURE',
        error: 'Failed to proxy telemetry request',
        details: err.message,
        timestamp: Date.now(),
      });
    }
  });

  // Benchmark API endpoint for reproducible deterministic benchmarks
  app.post('/api/benchmarks/run', (req: Request, res: Response) => {
    const { scenarioName, seed, numTrials, horizonMs, benchmarkType, traceData } = req.body || {};

    if (benchmarkType === 'out-of-sample' && Array.isArray(traceData)) {
      const outOfSampleReport = runOutOfSampleTelemetryBenchmark(traceData, {
        seed: seed !== undefined ? parseInt(seed, 10) : 42,
        horizonMs: horizonMs !== undefined ? parseInt(horizonMs, 10) : 500,
      });
      return res.json(outOfSampleReport);
    }

    const report = runDeterministicBenchmark({
      scenarioName,
      seed: seed !== undefined ? parseInt(seed, 10) : 42,
      numTrials: numTrials !== undefined ? parseInt(numTrials, 10) : 15,
      horizonMs: horizonMs !== undefined ? parseInt(horizonMs, 10) : 500,
      benchmarkType: benchmarkType || 'simulated_hrm',
    });
    return res.json(report);
  });

  // Mock / Sample Prometheus & OTLP endpoints for live testing
  app.get('/api/telemetry/sample/prometheus', (_req: Request, res: Response) => {
    const nowSec = Date.now() / 1000;
    const samplePrometheus = {
      status: 'success',
      data: {
        resultType: 'vector',
        result: [
          { metric: { __name__: 'container_cpu_usage_seconds_total', instance: 'ashburn-dc01' }, value: [nowSec, '68.4'] },
          { metric: { __name__: 'container_cpu_usage_seconds_total', instance: 'frankfurt-dc01' }, value: [nowSec, '54.2'] },
          { metric: { __name__: 'container_cpu_usage_seconds_total', instance: 'tokyo-dc01' }, value: [nowSec, '72.1'] },
          { metric: { __name__: 'container_cpu_usage_seconds_total', instance: 'dublin-dc01' }, value: [nowSec, '61.8'] },
          { metric: { __name__: 'container_cpu_usage_seconds_total', instance: 'singapore-dc01' }, value: [nowSec, '76.3'] },
          { metric: { __name__: 'container_cpu_usage_seconds_total', instance: 'saopaulo-dc01' }, value: [nowSec, '49.0'] },
          { metric: { __name__: 'http_request_duration_seconds', instance: 'ashburn-dc01' }, value: [nowSec, '0.021'] },
          { metric: { __name__: 'http_request_duration_seconds', instance: 'frankfurt-dc01' }, value: [nowSec, '0.016'] },
          { metric: { __name__: 'http_request_duration_seconds', instance: 'tokyo-dc01' }, value: [nowSec, '0.028'] },
          { metric: { __name__: 'http_request_duration_seconds', instance: 'dublin-dc01' }, value: [nowSec, '0.019'] },
          { metric: { __name__: 'http_request_duration_seconds', instance: 'singapore-dc01' }, value: [nowSec, '0.032'] },
          { metric: { __name__: 'http_request_duration_seconds', instance: 'saopaulo-dc01' }, value: [nowSec, '0.024'] },
          { metric: { __name__: 'node_hwmon_temp_celsius', instance: 'ashburn-dc01' }, value: [nowSec, '14.2'] },
          { metric: { __name__: 'node_hwmon_temp_celsius', instance: 'frankfurt-dc01' }, value: [nowSec, '16.1'] },
          { metric: { __name__: 'node_hwmon_temp_celsius', instance: 'tokyo-dc01' }, value: [nowSec, '18.5'] },
          { metric: { __name__: 'node_hwmon_temp_celsius', instance: 'dublin-dc01' }, value: [nowSec, '13.8'] },
          { metric: { __name__: 'node_hwmon_temp_celsius', instance: 'singapore-dc01' }, value: [nowSec, '21.0'] },
          { metric: { __name__: 'node_hwmon_temp_celsius', instance: 'saopaulo-dc01' }, value: [nowSec, '17.3'] },
          { metric: { __name__: 'facility_power_kw', instance: 'ashburn-dc01' }, value: [nowSec, '1.18'] },
          { metric: { __name__: 'facility_power_kw', instance: 'frankfurt-dc01' }, value: [nowSec, '1.14'] },
          { metric: { __name__: 'facility_power_kw', instance: 'tokyo-dc01' }, value: [nowSec, '1.25'] },
        ],
      },
    };
    return res.json(samplePrometheus);
  });

  // Vite middleware in dev
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // Production: server.cjs is bundled inside dist/, so dist/ IS appDir.
    // Dev (tsx): server.ts runs from the repo root, so dist/ is a subdir.
    const distPath = path.basename(appDir) === 'dist' ? appDir : path.join(appDir, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`HRM 4.1 Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
