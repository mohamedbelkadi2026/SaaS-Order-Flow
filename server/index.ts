// Pin the process to UTC before anything reads a date. The timestamp columns
// carry no timezone, so a process on local time would write local and read it
// back as UTC — an hour out, and two hours out whenever Morocco drops to UTC+0
// for Ramadan. Displays convert to the viewer's own zone in the browser.
process.env.TZ = process.env.TZ || 'UTC';

import express, { type Request, Response, NextFunction } from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import cors from "cors";
import compression from "compression";
import { registerRoutes } from "./routes";
import { registerCallLogRoutes } from "./call-log-routes";
import { registerAiLandingPageRoutes } from "./ai-landing-page-routes";
import { registerLivcashRoutes } from "./livcash-routes";
import { registerExpressRelaisRoutes } from "./express-relais-routes";
import { readExpressRelaisStatus } from "./integrations/express-relais-status";
import { registerLightfunnelsRoutes } from "./lightfunnels-routes";
import { registerMetaAdsRoutes } from "./meta-ads-routes";
import { setupAuth, ensureSessionTable } from "./auth";
import { serveStatic } from "./static";
import { createServer } from "http";
import { startWooCommerceSync } from "./jobs/woocommerce-sync";
import { startRecoveryJob } from "./recovery-job";
import { startAiConfirmationJob } from "./ai-confirmation-job";
import { syncAllGoogleSheets } from "./cron/sync-gsheets";
import { syncAllPublicSheets } from "./cron/sync-gsheets-public";
import { expireInactiveTajerDropOfferRequests } from "./cron/tajerdrop-offer-requests";
import { initSocket } from "./socket";
import { autoStartBaileys, autoStartDevices } from "./baileys-service";
import { db, pool, initializeDatabase } from "./db";
import { runMigrations } from "./migrate";
import { users } from "@shared/schema";
import { eq } from "drizzle-orm";
import path from "path";
import fs from "fs";

// SUPER_ADMIN_EMAIL — read from env (Railway → Variables on prod, Replit
// shared secrets on dev). The auto-seed only runs when this is set; if the
// env var is missing, existing super admins keep their flag and we just
// log a loud warning so deployers notice.
const SUPER_ADMIN_EMAIL = process.env.SUPER_ADMIN_EMAIL;
if (!SUPER_ADMIN_EMAIL) {
  console.error("=========================================================");
  console.error("[BOOT] SUPER_ADMIN_EMAIL environment variable is not set!");
  console.error("[BOOT] Add it in Railway → Variables → Redeploy (prod),");
  console.error("[BOOT] or in Replit Secrets (dev). Auto-seed is skipped.");
  console.error("=========================================================");
}

async function ensureSuperAdmin() {
  if (!SUPER_ADMIN_EMAIL) return; // skip silently if not configured
  try {
    const [user] = await db.select().from(users).where(eq(users.email, SUPER_ADMIN_EMAIL));
    if (user && !user.isSuperAdmin) {
      await db.update(users).set({ isSuperAdmin: 1 }).where(eq(users.email, SUPER_ADMIN_EMAIL));
      console.log("[SuperAdmin] isSuperAdmin flag set for", SUPER_ADMIN_EMAIL);
    }
  } catch (e) {
    console.warn("[SuperAdmin] Could not seed super admin:", e);
  }
}

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  console.log(`${formattedTime} [${source}] ${message}`);
}

// ── Shared interval registry — used for graceful shutdown ─────────────────────
const intervals: NodeJS.Timeout[] = [];

// ── Global uncaught exception handler ─────────────────────────────────────────
process.on("uncaughtException", (err: Error) => {
  const msg = err?.message ?? String(err);
  if (
    msg.includes("Unsupported state or unable to authenticate") ||
    msg.includes("aesDecryptGCM") ||
    msg.includes("decodeFrame") ||
    msg.includes("noise-handler") ||
    msg.includes("Connection Closed") ||
    msg.includes("ECONNRESET") ||
    msg.includes("EPIPE") ||
    msg.includes("read ECONNRESET")
  ) {
    console.warn("[Non-fatal error, continuing]:", msg);
    return;
  }
  console.error("[FATAL] Uncaught exception:", err);
  // Log only — do not exit. Let the process manager decide.
});

process.on("unhandledRejection", (reason: unknown) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error("[UnhandledRejection — continuing]:", msg);
});

// ── Graceful shutdown on SIGTERM / SIGINT ─────────────────────────────────────
const app = express();
const httpServer = createServer(app);

process.on("SIGTERM", () => {
  console.log("[Shutdown] SIGTERM received — closing gracefully...");
  intervals.forEach(clearInterval);
  httpServer.close(() => {
    console.log("[Shutdown] HTTP server closed");
    pool.end(() => {
      console.log("[Shutdown] DB pool closed");
      process.exit(0);
    });
  });
  setTimeout(() => {
    console.error("[Shutdown] Forced exit after 15s");
    process.exit(1);
  }, 15000);
});

process.on("SIGINT", () => {
  intervals.forEach(clearInterval);
  httpServer.close(() => process.exit(0));
});

// ── Trust the Railway / Cloudflare proxy — MUST be first ──────────────────────
// Without this, Express sees every request as HTTP (x-forwarded-proto is ignored),
// causing session cookies to be rejected in production and redirect loops.
app.set("trust proxy", true);

// ── Health probes — synchronous, registered before everything else ─────────────
// Railway checks these immediately on deploy. They must never be blocked
// by Helmet, rate-limiters, body-parsers, auth, or static-file middleware.
app.get("/health",     (_req, res) => res.status(200).send("OK"));
app.get("/api/health", (_req, res) =>
  res.status(200).json({ status: "ok", uptime: process.uptime() })
);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
    webhookRawBody?: Buffer; // set by the webhook raw-body capture middleware
  }
}

const isProduction = process.env.NODE_ENV === "production";

// ── CORS — allow the production domain + Railway previews ─────────────────────
const ALLOWED_ORIGINS = [
  "https://tajergrow.com",
  "https://www.tajergrow.com",
  /https:\/\/.*\.railway\.app$/,
  /https:\/\/.*\.up\.railway\.app$/,
];
// ── Gzip compression — shrinks JSON/HTML/JS responses over the wire ──────────
// Skip Server-Sent Events: compressing/buffering text/event-stream breaks the
// real-time monitoring streams (WhatsApp, shipping progress, new orders).
app.use(compression({
  filter: (req, res) => {
    const ct = String(res.getHeader("Content-Type") || "");
    if (ct.includes("text/event-stream")) return false;
    return compression.filter(req, res);
  },
}));

app.use(cors({
  origin: (origin, callback) => {
    // allow requests with no origin (server-to-server, mobile, curl)
    if (!origin) return callback(null, true);
    const ok = ALLOWED_ORIGINS.some((allowed) =>
      allowed instanceof RegExp ? allowed.test(origin) : allowed === origin
    );
    if (ok || !isProduction) {
      callback(null, true);
    } else {
      console.warn("[CORS] Blocked origin:", origin);
      callback(null, false);
    }
  },
  credentials: true,
}));

// ── Security headers ──────────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: isProduction ? {
    directives: {
      scriptSrc: ["'self'", "https://connect.facebook.net"],
      frameSrc: ["'self'", "https://www.facebook.com", "https://web.facebook.com"],
    },
  } : false,
  crossOriginEmbedderPolicy: false,
  // Keep the opener relationship used by Meta's OAuth popup to return its code.
  // The SPA can open signup after client-side navigation from any page.
  crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
}));

// ── Brute-force protection on auth endpoints ──────────────────────────────────
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Trop de tentatives. Veuillez réessayer dans 15 minutes." },
});
app.use("/api/auth/login",  authLimiter);
app.use("/api/auth/signup", authLimiter);

// ── General API rate limit ────────────────────────────────────────────────────
// 200 requests per minute per IP is plenty for a logged-in user clicking
// around the UI but stops scrapers cold. Webhooks are exempt because
// carriers (Shopify, YouCan, Digylog, Ameex…) can legitimately flood us
// during traffic spikes.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Trop de requêtes. Veuillez patienter une minute." },
  // IMPORTANT: this middleware is mounted at "/api/", which means Express
  // strips the mount path before invoking it — so `req.path` here is
  // "/webhooks/..." (without the /api prefix). Use req.originalUrl to
  // reliably match the full incoming URL.
  skip: (req) => req.originalUrl.startsWith("/api/webhooks/"),
});
app.use("/api/", apiLimiter);

// ── Stricter limit on heavy / scraping-prone endpoints ────────────────────────
// Order/dashboard/stats/exports endpoints either return large datasets or
// are computationally expensive. 30/min is enough for a real user (one
// every two seconds) but blocks data-scraping bursts.
const heavyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Trop de requêtes sur cette ressource. Veuillez patienter." },
});
app.use("/api/orders/all",         heavyLimiter);
app.use("/api/orders/filtered",    heavyLimiter);
app.use("/api/dashboard",          heavyLimiter);
app.use("/api/stats",              heavyLimiter);
app.use("/api/agents/performance", heavyLimiter);
app.use("/api/exports",            heavyLimiter);

// ── Bounded concurrency for expensive read-only endpoints ───────────────────
// The DB pool is shared with authentication, webhooks and order writes.
// Do not allow an unbounded stampede of long-running dashboard reads to exhaust
// all ten connections. Preserve existing route handlers and their results.
// This gate runs before authentication and the route handlers, but is restricted
// to GET requests: order updates, shipping and webhook writes are untouched.
const heavyReadLimits = {
  stats: {active: 0, max: Math.max(1, Math.min(4, Number(process.env.STATS_READ_CONCURRENCY) || 2)), waiting: [] as Array<() => void>},
  orders: {active: 0, max: Math.max(1, Math.min(6, Number(process.env.ORDERS_READ_CONCURRENCY) || 4)), waiting: [] as Array<() => void>},
};
app.use((req, res, next) => {
  if (req.method !== "GET") return next();
  const path = req.path.replace(/\/$/, "");
  const group = path === "/api/stats/filtered" ? heavyReadLimits.stats
    : (path === "/api/orders" || path === "/api/orders/filtered") ? heavyReadLimits.orders
    : null;
  if (!group) return next();

  let started = false;
  let released = false;
  let queueTimeout: NodeJS.Timeout | undefined;
  const release = () => {
    if (released) return;
    released = true;
    if (queueTimeout) clearTimeout(queueTimeout);
    if (!started) {
      const position = group.waiting.indexOf(start);
      if (position !== -1) group.waiting.splice(position, 1);
      return;
    }
    group.active = Math.max(0, group.active - 1);
    const nextRequest = group.waiting.shift();
    if (nextRequest) nextRequest();
  };
  const start = () => {
    if (released || res.destroyed || res.writableEnded) return;
    if (queueTimeout) clearTimeout(queueTimeout);
    started = true;
    group.active++;
    next();
  };

  res.once("finish", release);
  res.once("close", release);
  if (group.active < group.max && group.waiting.length === 0) return start();
  if (group.waiting.length >= 40) {
    res.setHeader("Retry-After", "3");
    return res.status(503).json({message:"Serveur occupé, réessayez dans quelques secondes."});
  }
  group.waiting.push(start);
  queueTimeout = setTimeout(() => {
    if (started || released) return;
    release();
    if (!res.headersSent && !res.destroyed) {
      res.setHeader("Retry-After", "3");
      res.status(503).json({message:"Serveur occupé, réessayez dans quelques secondes."});
    }
  }, 12000);
});

// ── Webhook raw-body capture (MUST come before express.json / express.urlencoded) ──
// express.urlencoded() only parses when Content-Type is exactly
// application/x-www-form-urlencoded. Some carriers (Ameex, etc.) send with a
// missing, wrong, or charset-suffixed Content-Type, causing req.body to arrive
// as an empty object. This middleware reads the raw stream for all /api/webhooks/
// and /api/webhook/ paths, stores the buffer in req.webhookRawBody, and parses
// defensively (urlencoded first, then JSON) so the handler always sees the fields.
app.use(['/api/webhooks/', '/api/webhook/'], (req: any, _res: any, next: any) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    try {
      const raw = Buffer.concat(chunks);
      req.webhookRawBody = raw;
      const rawStr = raw.toString('utf-8').trim();
      if (!rawStr) { next(); return; }

      const ct = (req.headers['content-type'] || '').toLowerCase().trim();

      // If Content-Type is explicitly JSON, try JSON first
      if (ct.startsWith('application/json')) {
        try {
          req.body = JSON.parse(rawStr);
          (req as any)._body = true; // signal body-parser not to re-read / overwrite
          next(); return;
        } catch { /* fall through */ }
      }

      // Try URL-encoded (covers application/x-www-form-urlencoded, text/plain,
      // no Content-Type, and even wrong content-type headers with form bodies).
      // IMPORTANT: setting _body=true prevents express.urlencoded() from re-reading
      // the now-drained stream and overwriting req.body with {}.
      try {
        const params: Record<string, string> = {};
        new URLSearchParams(rawStr).forEach((v: string, k: string) => { params[k] = v; });
        if (Object.keys(params).length > 0) {
          req.body = params;
          (req as any)._body = true;
          next(); return;
        }
      } catch { /* fall through */ }

      // Last resort: try JSON
      try { req.body = JSON.parse(rawStr); } catch { req.body = {}; }
      (req as any)._body = true;
      next();
    } catch (e) {
      next(); // never block the webhook on a parse error
    }
  });
  req.on('error', next);
});

// ── Body parsers (MUST come before any route handlers) ───────────────────────
app.use(
  express.json({
    limit: "2mb",
    verify: (req, _res, buf) => { req.rawBody = buf; },
  }),
);
app.use(express.urlencoded({ extended: false }));

// ── Uploaded files served statically ─────────────────────────────────────────
const DATA_DIR = process.env.DATA_DIR ?? path.resolve(".");
const uploadsDir = path.join(DATA_DIR, "uploads");
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
app.use("/uploads", express.static(uploadsDir));

// ── Request logger ────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  const start = Date.now();
  const p = req.path;
  let capturedJsonResponse: Record<string, any> | undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (p.startsWith("/api")) {
      let logLine = `${req.method} ${p} ${res.statusCode} in ${duration}ms`;
      // Never serialize response bodies in request logs: they may contain
      // customer PII, and JSON.stringify large order payloads blocks the event loop.
      // Keep route, HTTP status and duration for latency diagnostics.
      log(logLine);
      // Structured, low-overhead diagnostics for real multi-user bottlenecks.
      // Only emit slow requests; never log query strings, response bodies or user data.
      if (duration >= 2000 && !p.includes("/webhook")) {
        console.warn("[PERF-SLOW-API]", JSON.stringify({
          method: req.method,
          path: p,
          durationMs: duration,
          status: res.statusCode,
          dbPoolTotal: pool.totalCount,
          dbPoolIdle: pool.idleCount,
          dbPoolWaiting: pool.waitingCount,
        }));
      }
    }
  });

  next();
});

// ── Global request timeout ──────────────────────────────────────────────────
// Do not send a 504 while an async route is still running. The old middleware
// sent a response at 25s, then the route later called res.json(), producing
// ERR_HTTP_HEADERS_SENT and, in the worst case, an uncaught exception that
// destabilised the whole process. We still log slow requests for diagnostics;
// infrastructure/proxy timeouts remain the hard network safety net.
app.use((req, res, next) => {
  if (req.path === '/health' || req.path === '/api/health') return next();

  // SSE endpoints are intentionally long-lived (minutes/hours). Treating them
  // as a 25s "slow request" creates false alarms and log storms when several
  // users have Live Monitoring open. They do not hold a DB connection.
  const isEventStream =
    req.path.endsWith('/events') &&
    (req.path.startsWith('/api/automation/') || req.path.startsWith('/api/'));

  if (isEventStream) return next();

  const slowTimer = setTimeout(() => {
    if (!res.writableEnded) {
      console.warn(`[SLOW_REQUEST] ${req.method} ${req.path} still running after 25s`);
    }
  }, 25000);
  res.on('finish', () => clearTimeout(slowTimer));
  res.on('close', () => clearTimeout(slowTimer));
  next();
});

// ── Cloudflare 524 prevention — keepalive headers ─────────────────────────────
app.use((req, res, next) => {
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Keep-Alive', 'timeout=60');
  next();
});

(async () => {
  // ── Run pending migrations BEFORE accepting traffic ───────────────────────
  // Versioned, transaction-wrapped runner over the /migrations folder. Every
  // .sql file is applied at most once (tracked in public._migrations) and
  // re-runs are no-ops. If a migration fails, this throws and the process
  // exits — Railway then keeps the previous deploy serving traffic instead
  // of bringing the app up with a broken schema.
  try {
    console.log("[BOOT] Checking for pending migrations…");
    await runMigrations(process.env.DATABASE_URL ?? "");
  } catch (err: any) {
    console.error("[BOOT] Migration failed — aborting boot. Previous deploy stays live.");
    console.error(err);
    process.exit(1);
  }

  // ── Register ALL routes BEFORE opening the port ───────────────────────────
  // This guarantees no request can arrive before routes are wired up.
  // (Health probes above are exempt — they're synchronous and always available.)

  // 0. Ensure the sessions table exists in the DB BEFORE setting up auth.
  //    connect-pg-simple's createTableIfMissing is unreliable on first boot;
  //    we do it explicitly so req.login() never fails with "relation not found".
  await ensureSessionTable();

  // ── PUBLIC WEBHOOK ROUTES — registered BEFORE setupAuth/session middleware ──
  // These routes must be reachable by carrier servers (Digylog, etc.) without
  // any authentication or session cookie. Registering them here guarantees
  // passport.session() and requireAuth are NEVER applied to them.

  // Test endpoint: POST /api/debug-webhook — returns 200 with echo of body.
  // Use this to confirm Digylog can reach the server at all.
  app.post("/api/debug-webhook", async (req: Request, res: Response) => {
    const payload = JSON.stringify(req.body, null, 2);
    console.log('[DEBUG-WEBHOOK-TEST]: Hit! Body:', payload);
    try {
      const { storage: st } = await import("./storage");
      await st.createIntegrationLog({
        storeId: 1, integrationId: null, provider: 'debug',
        action: 'webhook_hit', status: 'success',
        message: `🔔 DEBUG-WEBHOOK-TEST reçu — keys: ${Object.keys(req.body || {}).join(', ')}`,
        payload: payload.slice(0, 500),
      });
    } catch (_) { /* non-fatal */ }
    res.json({ received: true, keys: Object.keys(req.body || {}), body: req.body });
  });

  // ── Simplified public Digylog webhook — /api/webhook/digylog/public ─────────
  // SECURITY (P0-7): This endpoint was previously fully public. It now
  // REQUIRES a shared secret passed as either:
  //   - HTTP header:  X-Webhook-Token: <DIGYLOG_PUBLIC_TOKEN>
  //   - Query param:  ?token=<DIGYLOG_PUBLIC_TOKEN>
  //
  // The expected token must be set in env var DIGYLOG_PUBLIC_TOKEN on
  // both Replit AND Railway. If the env var is unset, the endpoint is
  // disabled (returns 503) so we never accept unauthenticated webhooks.
  // Configure the same token in your Digylog dashboard's webhook URL.
  app.post("/api/webhook/digylog/public", async (req: Request, res: Response) => {
    const expected = (process.env.DIGYLOG_PUBLIC_TOKEN || "").trim();
    if (!expected || expected.length < 24) {
      console.warn("[DIGYLOG-PUBLIC-SEC] DIGYLOG_PUBLIC_TOKEN not set or too short (<24) — endpoint disabled. Set env var on Replit + Railway.");
      return res.status(503).json({ message: "Webhook endpoint not configured" });
    }
    const headerToken = (req.header("x-webhook-token") || "").trim();
    const queryToken  = (typeof req.query.token === "string" ? req.query.token : "").trim();
    const provided    = headerToken || queryToken;
    if (!provided || provided.length < 24 || provided !== expected) {
      console.warn("[DIGYLOG-PUBLIC-SEC] missing/invalid token — rejected");
      return res.status(401).json({ message: "Invalid webhook token" });
    }

    const rawBody  = JSON.stringify(req.body);
    const bodyKeys = Object.keys(req.body || {}).join(', ') || '(empty)';

    console.log('=== DIGYLOG PUBLIC WEBHOOK ===');
    console.log('Keys:', bodyKeys);
    console.log('Body:', JSON.stringify(req.body, null, 2));

    // Respond immediately so Digylog doesn't time out
    res.json({ received: true });

    // ── Step 1: Write immediate log (storeId=1 as placeholder) ───────────
    const { storage: st } = await import("./storage");
    try {
      await st.createIntegrationLog({
        storeId: 1, integrationId: null, provider: 'digylog',
        action: 'webhook_received', status: 'success',
        message: `🔔 RAW HIT FROM DIGYLOG — keys: ${bodyKeys}`,
        payload: rawBody.slice(0, 1000),
      });
    } catch (e) {
      console.error('[DigylogPublic:log1-error]', e);
    }

    // ── Step 2: Extract identifiers ───────────────────────────────────────
    const b = req.body || {};
    const incomingTracking = (
      b.traking || b.tracking || b.barcode || b.tracking_number || b.code_suivi ||
      b.track_number || b.colis_id || b.colis || ""
    ).toString().trim();

    const rawText = (
      b.last_event || b.etat_libelle || b.statut_libelle || b.libelle ||
      b.label      || b.last_status  || b.current_status || b.event_label ||
      b.event      || b.status       || b.etat            || b.statut ||
      b.description || ""
    ).trim() || (
      // body-scan fallback: first string value that looks like a status phrase
      Object.values(b).find((v): v is string =>
        typeof v === 'string' && v.length > 3 &&
        !v.startsWith('http') && v !== incomingTracking
      ) || ""
    );

    if (!incomingTracking) {
      console.warn('[DigylogPublic]: No tracking number found in payload');
      return;
    }

    // ── Step 3: Find order — cross-store, case-insensitive ────────────────
    let order: any;
    try {
      order = await st.getOrderByTrackingNumberAnyStore(incomingTracking);
    } catch (e) {
      console.error('[DigylogPublic:match-error]', e);
      return;
    }

    if (!order) {
      console.warn(`[DigylogPublic]: No order found for tracking="${incomingTracking}"`);
      try {
        await st.createIntegrationLog({
          storeId: 1, integrationId: null, provider: 'digylog',
          action: 'webhook_no_match', status: 'fail',
          message: `⚠️ Commande introuvable — tracking: "${incomingTracking}" | statut: "${rawText}"`,
          payload: rawBody.slice(0, 1000),
        });
      } catch (_) {}
      return;
    }

    // ── Step 4: Map status ────────────────────────────────────────────────
    const rawLow = rawText.toLowerCase();
    let newStatus = "in_progress";
    if (rawLow.includes("livr") || rawLow.includes("distribu")) newStatus = "delivered";
    else if (rawLow.includes("refus") || rawLow.includes("retour") || rawLow.includes("annul")) newStatus = "refused";
    else if (rawLow.includes("injoignable") || rawLow.includes("pas de réponse")) newStatus = "Injoignable";

    // ── Step 5: Update order ──────────────────────────────────────────────
    try {
      await st.updateOrder(order.id, { commentStatus: rawText || incomingTracking });
      await st.updateOrderStatus(order.id, newStatus);
    } catch (e) {
      console.error('[DigylogPublic:update-error]', e);
      return;
    }

    console.log(`[WEBHOOK-SUCCESS]: Updated Order ID ${order.id} (${order.orderNumber}) → status="${newStatus}" commentStatus="${rawText}" tracking="${incomingTracking}"`);

    // ── Step 6: Journal entry + real-time broadcast ───────────────────────
    try {
      await st.createIntegrationLog({
        storeId: order.storeId, integrationId: null, provider: 'digylog',
        action: 'status_update', status: 'success',
        message: `✅ Commande #${order.orderNumber} → "${rawText}" (statut: ${newStatus}) [tracking: ${incomingTracking}]`,
        payload: rawBody.slice(0, 1000),
      });
    } catch (_) {}

    try {
      const { broadcastToStore } = await import("./sse");
      broadcastToStore(order.storeId, "order_updated", {
        orderId: order.id, status: newStatus, commentStatus: rawText,
      });
    } catch (_) {}
  });

  // Early carrier webhook logger — fires BEFORE any route handler in routes.ts.
  // Writes an immediate DB log entry so it appears in the Journal tab even if
  // the order-matching logic later fails. Calls next() to hand off to routes.ts.
  app.post("/api/webhooks/carrier/:storeId/:carrierName", async (req: Request, res: Response, next: NextFunction) => {
    console.log('=== CARRIER WEBHOOK EARLY HANDLER ===');
    console.log('Params:', req.params);
    console.log('Body:', JSON.stringify(req.body, null, 2));

    const storeId = Number(req.params.storeId);
    const carrier = req.params.carrierName || 'unknown';
    const keys    = Object.keys(req.body || {}).join(', ') || '(empty)';

    if (!isNaN(storeId) && storeId > 0) {
      try {
        const { storage: st } = await import("./storage");
        await st.createIntegrationLog({
          storeId, integrationId: null, provider: carrier,
          action: 'webhook_hit', status: 'success',
          message: `🔔 DEBUG: Webhook Hit — carrier: ${carrier} — keys: ${keys}`,
          payload: JSON.stringify(req.body).slice(0, 500),
        });
      } catch (e) {
        console.error('[EarlyWebhook:log-error]', e);
      }
    } else {
      console.warn('[EarlyWebhook]: storeId invalide ou manquant:', req.params.storeId);
    }

    next(); // pass to the real handler registered in routes.ts
  });

  // ── Early Shopify webhook pre-flight logger ────────────────────────────────
  // Registered BEFORE setupAuth so session/passport middleware never touches it.
  // Logs the raw hit immediately (for Railway log visibility) then calls next()
  // to hand off processing to the full handler registered in routes.ts.
  app.post("/api/webhooks/shopify/order/:webhookKey", async (req: Request, res: Response, next: NextFunction) => {
    console.log('--- NEW SHOPIFY WEBHOOK ARRIVED ---');
    console.log('Key:', req.params.webhookKey);
    console.log('Topic:', req.headers['x-shopify-topic'] || 'n/a');
    console.log('Body:', JSON.stringify(req.body));
    next(); // hand off to the real handler in routes.ts
  });

  // ── Canonical public URL endpoint — used by frontend to generate correct webhook URLs ──
  app.get("/api/system/public-url", (_req, res) => {
    // Railway sets RAILWAY_PUBLIC_DOMAIN; fall back to custom domain then localhost
    const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN;
    const customDomain = process.env.APP_PUBLIC_URL;
    const publicUrl = railwayDomain
      ? `https://${railwayDomain}`
      : customDomain
      ? customDomain
      : null; // null → frontend uses window.location.origin
    res.json({ publicUrl });
  });

  // 0b. Debug/diagnostic endpoint — useful for Railway log inspection
  app.get("/api/debug", async (_req, res) => {
    try {
      const dbResult = await import("./db").then(m => m.pool.query("SELECT NOW() AS now, current_database() AS db"));
      res.json({
        status: "ok",
        time: dbResult.rows[0].now,
        database: dbResult.rows[0].db,
        node: process.version,
        env: process.env.NODE_ENV,
        sessionSecret: process.env.SESSION_SECRET ? "SET" : "MISSING (using random fallback)",
        databaseUrl: process.env.DATABASE_URL
          ? process.env.DATABASE_URL.replace(/:\/\/[^@]+@/, "://***@")
          : "NOT SET",
      });
    } catch (err: any) {
      res.status(500).json({ status: "error", message: err.message });
    }
  });

  // 0. Startup DB migrations — ensures critical tables exist on Railway prod
  await initializeDatabase();

  // 1. Auth middleware + login/logout/signup/user routes
  setupAuth(app);
  console.log("[Startup] Auth routes registered (/api/auth/login, /api/auth/signup, ...)");

  // Magasin choices for manual order creation. This is deliberately a
  // separate, read-only endpoint: do not broaden /api/magasins or the agent's
  // access to existing orders and statistics.
  app.get("/api/magasins/order-create", async (req, res) => {
    if (!req.isAuthenticated?.() || !req.user?.storeId) {
      return res.status(401).json({message:"Connexion requise"});
    }
    try {
      const { db: dbInst } = await import("./db");
      const { stores: storeTable } = await import("@shared/schema");
      const { eq: equal, or: either } = await import("drizzle-orm");
      const main = await dbInst.select({
        id:storeTable.id, name:storeTable.name, ownerId:storeTable.ownerId,
      }).from(storeTable).where(equal(storeTable.id, req.user.storeId)).limit(1);
      if (!main.length) return res.status(404).json({message:"Compte magasin introuvable"});
      const ownerId = main[0].ownerId || (req.user.role === "owner" ? req.user.id : null);
      if (!ownerId) {
        return res.json([{id:main[0].id,name:main[0].name}]);
      }
      const accessible = await dbInst.select({
        id:storeTable.id,name:storeTable.name,
      }).from(storeTable).where(either(
        equal(storeTable.ownerId,ownerId),
        equal(storeTable.id,main[0].id),
      ));
      return res.json(accessible.sort((a,b) => a.name.localeCompare(b.name)));
    } catch (error:any) {
      console.error("[ORDER-CREATE-MAGASINS]",error?.message);
      return res.status(500).json({message:"Impossible de charger les boutiques"});
    }
  });

  // 1b. Manual call-history routes (authenticated via the session above)
  registerCallLogRoutes(app);
  registerAiLandingPageRoutes(app);
  registerExpressRelaisRoutes(app);
  registerLivcashRoutes(app);
  registerLightfunnelsRoutes(app);
  registerMetaAdsRoutes(app);

  // 1c. Initialize Socket.io (must be before routes so emit helpers are ready)
  initSocket(httpServer);

  // 2. All other API routes
  await registerRoutes(httpServer, app);
  console.log("[Startup] API routes registered");

  // Never let an unhandled Lightfunnels API path fall through to the React
  // index.html fallback. The UI would otherwise attempt to parse HTML as JSON
  // and hide the actual routing/deploy issue.
  app.use("/api/lightfunnels", (req, res) => {
    console.warn("[LIGHTFUNNELS] unmatched API route", { method: req.method, path: req.path });
    res.status(404).json({ message: "Route API Lightfunnels indisponible. Vérifiez la version déployée sur Railway." });
  });

  // 3. Global error handler (must come after routes, before static)
  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const isProd = process.env.NODE_ENV === "production";

    // Always log full details — stack trace is critical for Railway debugging
    console.error(`[SERVER_ERROR] status=${status} message=${err.message}`);
    if (err.stack) console.error(err.stack);

    if (res.headersSent) return next(err);

    const message = isProd && status === 500
      ? "Une erreur s'est produite. Veuillez réessayer."
      : (err.message || "Internal Server Error");

    return res.status(status).json({ message });
  });

  // 4. Static file serving + React Router catch-all (must be LAST)
  if (isProduction) {
    serveStatic(app);
    console.log("[Startup] Static file serving enabled (production)");
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // ── NOW open the port — all routes are ready ──────────────────────────────
  const port = parseInt(process.env.PORT || "5000", 10);
  await new Promise<void>((resolve) =>
    httpServer.listen({ port, host: "0.0.0.0", reusePort: true }, () => {
      console.log(`HEALTHCHECK_READY: Port ${port} is now open.`);
      log(`serving on port ${port}`);
      resolve();
    })
  );

  // ── One-shot Ameex CSV backfill (Railway only, gated on env var) ────────
  if (process.env.RUN_AMEEX_CSV_BACKFILL === "1") {
    console.log("[AMEEX-CSV-BACKFILL] Env flag detected — running in 3 s…");
    setTimeout(async () => {
      try {
        const { runAmeexCsvBackfill } = await import("./ameex-csv-backfill-once");
        await runAmeexCsvBackfill();
      } catch (err: any) {
        console.error("[AMEEX-CSV-BACKFILL] FATAL:", err?.message ?? err);
      }
    }, 3000);
  }

  // ── One-shot Ameex carrier correction (Railway only, gated on env var) ───
  // =1        → dry-run: logs which orders need correction, writes nothing
  // =apply    → applies corrections (shippingProvider/carrierName → 'ameex')
  if (process.env.RUN_AMEEX_CARRIER_CORRECTION) {
    const mode = process.env.RUN_AMEEX_CARRIER_CORRECTION;
    console.log(`[AMEEX-CARRIER-FIX] Env flag detected (mode=${mode}) — running in 4 s…`);
    setTimeout(async () => {
      try {
        const { runAmeexCarrierCorrection } = await import("./ameex-carrier-correction");
        await runAmeexCarrierCorrection();
      } catch (err: any) {
        console.error("[AMEEX-CARRIER-FIX] FATAL:", err?.message ?? err);
      }
    }, 4000);
  }

  // ── DB keepalive — ping every 4 min to prevent idle connection drops ─────
  const dbKeepalive = setInterval(async () => {
    try {
      await pool.query("SELECT 1");
    } catch (err: any) {
      console.error("[Keepalive] DB ping failed:", err.message);
    }
  }, 4 * 60 * 1000);
  intervals.push(dbKeepalive);

  // ── Background jobs — start after port is open ────────────────────────────
  await ensureSuperAdmin();
  startWooCommerceSync(intervals);
  startRecoveryJob(intervals);
  startAiConfirmationJob(intervals);

  // Prevent long-running carrier polls from overlapping their next scheduled run.
  // A slow carrier API must not multiply concurrent jobs and saturate the DB pool.
  const activeCarrierPolls = new Set<string>();
  async function runCarrierPollOnce(name: string, job: () => Promise<void>): Promise<void> {
    if (activeCarrierPolls.has(name)) {
      console.warn(`[CARRIER-POLL] Skipping overlapping ${name} run`);
      return;
    }
    activeCarrierPolls.add(name);
    try { await job(); }
    finally { activeCarrierPolls.delete(name); }
  }

  // Ameex: fill missing fees on already delivered orders and future deliveries.
  // This is an idempotent, bounded DB-only backfill; never changes a non-zero
  // fee, shipping provider, order status or another carrier's orders.
  // Amounts are stored in centimes: Casablanca 20 DH, everywhere else 35 DH.
  async function fillMissingAmeexDeliveredFees() {
    try {
      const { sql } = await import("drizzle-orm");
      const { db } = await import("./db");
      const { broadcastToStore } = await import("./sse");
      const result: any = await db.execute(sql`
        WITH eligible AS (
          SELECT id,
                 CASE
                   WHEN LOWER(TRIM(REGEXP_REPLACE(TRANSLATE(
                        COALESCE(customer_city, ''),
                        'ÀÂÄÁàâäáÉÈÊËéèêëÎÏÍîïíÔÖÓôöóÙÛÜÚùûüúÇç',
                        'AAAAaaaaEEEEeeeeIIIiiiOOOoooUUUUuuuuCc'
                      ), '[^a-zA-Z0-9ء-ي]+', ' ', 'g'))) IN
                        ('casablanca', 'casa', 'dar el beida', 'dar beida', 'الدار البيضاء', 'الدارالبيضاء')
                     THEN 2000 ELSE 3500
                 END AS delivery_fee
          FROM orders
          WHERE LOWER(TRIM(COALESCE(shipping_provider, carrier_name, ''))) = 'ameex'
            AND LOWER(TRIM(COALESCE(status, ''))) IN ('delivered','livré','livrée','livre','livree','livraison effectuée')
            AND COALESCE(shipping_cost, 0) <= 0
          ORDER BY id
          LIMIT 200
        )
        UPDATE orders AS o
        SET shipping_cost = eligible.delivery_fee
        FROM eligible
        WHERE o.id = eligible.id AND COALESCE(o.shipping_cost, 0) <= 0
        RETURNING o.id, o.store_id, o.shipping_cost
      `);
      const rows: any[] = Array.isArray(result) ? result : result?.rows || [];
      for (const order of rows) {
        broadcastToStore(Number(order.store_id), "order_updated", {
          orderId: Number(order.id), shippingCost: Number(order.shipping_cost),
        });
      }
      if (rows.length) console.info("[AMEEX-FEE-BACKFILL]", {updated:rows.length, casablanca20:rows.filter(r=>Number(r.shipping_cost)===2000).length, other35:rows.filter(r=>Number(r.shipping_cost)===3500).length});
    } catch (err:any) {
      console.error("[AMEEX-FEE-BACKFILL] Error:", String(err?.message || err).slice(0,220));
    }
  }
  let ameexFeeRunning = false;
  async function runAmeexFeeBackfill() {
    if (ameexFeeRunning) return;
    ameexFeeRunning = true;
    try { await fillMissingAmeexDeliveredFees(); }
    finally { ameexFeeRunning = false; }
  }
  setTimeout(() => void runAmeexFeeBackfill(), 45_000);
  intervals.push(setInterval(() => void runAmeexFeeBackfill(), 10 * 60 * 1000));

  // ── Auto Digylog status sync ───────────────────────────────────────────────
  async function runDigylogSync(label: string) {
    try {
      const { storage: st } = await import('./storage');
      const { trackDigylogShipment } = await import('./services/carrier-service');
      const { db: dbInst } = await import('./db');
      const { carrierAccounts: caTable } = await import('@shared/schema');
      const { eq: eqFn } = await import('drizzle-orm');

      const accounts = await dbInst.select().from(caTable)
        .where(eqFn(caTable.carrierName, 'digylog'));

      for (const account of accounts) {
        const storeId = (account as any).storeId;
        const apiKey  = (account as any).apiKey;
        // Query only active Digylog parcels, without hydrating every store order.
        // NearYa fee backfill runs in the dedicated NearYa sync job.
        const toSync = await st.getCarrierOrdersForSync(storeId, 'digylog');
        if (!toSync.length) continue;

        console.log(`[AUTO-SYNC][${label}] store=${storeId}: syncing ${toSync.length} orders`);
        for (const order of toSync) {
          const result = await trackDigylogShipment(order.trackNumber!, apiKey);
          console.log(`[DIGYLOG-SYNC-DEBUG] order=${(order as any).orderNumber} result.deliveryCost=${result.deliveryCost} order.shippingCost=${(order as any).shippingCost}`);

          // Save deliveryCost from tracking result if available and not yet set
          if (result.deliveryCost && result.deliveryCost > 0 && !(order as any).shippingCost) {
            await st.updateOrder(order.id, { shippingCost: result.deliveryCost });
            console.log(`[AUTO-SYNC] DeliveryCost saved for #${(order as any).orderNumber}: ${result.deliveryCost}`);
          }

          if (result.status && result.status !== order.status) {
            await st.updateOrderStatus(order.id, result.status);
            await st.updateOrder(order.id, { commentStatus: result.rawStatus || result.status });

            // Fallback: set shippingCost from static deliveryFee if not already set
            if (result.status === 'delivered' && !(order as any).shippingCost) {
              const fee = (account as any).deliveryFee || 0;
              if (fee > 0) {
                await st.updateOrder(order.id, { shippingCost: fee });
              }
            }

            await st.createOrderFollowUpLog({
              orderId: order.id,
              agentId: null,
              agentName: 'Digylog Auto-Sync',
              note: `📦 Statut mis à jour automatiquement: ${result.rawStatus} → ${result.status}`,
            });
            console.log(`[AUTO-SYNC][${label}] Order #${(order as any).orderNumber} → ${result.rawStatus} (${result.status})`);
            try {
              const { broadcastToStore } = await import('./sse');
              broadcastToStore(storeId, 'order_updated', {
                orderId: order.id,
                status: result.status,
                commentStatus: result.rawStatus,
              });
            } catch {}
          }
        }
      }
    } catch (err: any) {
      console.error(`[AUTO-SYNC][${label}] Error:`, err?.message);
    }
  }

  // Scheduled carrier polling is enabled by default for backward compatibility.
  // When deploying a dedicated scheduler service, set CARRIER_SYNC_ROLE=web on
  // the HTTP service and CARRIER_SYNC_ROLE=worker on ONE scheduler instance.
  // This only separates scheduled polling; webhooks remain on the HTTP service.
  const carrierSyncRole = process.env.CARRIER_SYNC_ROLE || 'both';
  const runScheduledCarrierSync = carrierSyncRole !== 'web';
  if (!['web', 'worker', 'both'].includes(carrierSyncRole)) {
    console.warn('[CARRIER-SYNC] Unknown CARRIER_SYNC_ROLE; scheduled polling remains enabled');
  }

  // Run once after 2 minutes on startup, then every 15 minutes
  if (runScheduledCarrierSync) {
    setTimeout(() => runCarrierPollOnce("digylog", () => runDigylogSync('initial')), 2 * 60 * 1000);
    const autoDigylogSync = setInterval(() => runCarrierPollOnce("digylog", () => runDigylogSync('interval')), 15 * 60 * 1000);
    intervals.push(autoDigylogSync);
  }

  if (runScheduledCarrierSync) {
    const pollLivcash = () => runCarrierPollOnce("livcash", async () => {
      const { syncLivcash } = await import("./jobs/livcash-sync");
      await syncLivcash();
    });
    setTimeout(pollLivcash, 90 * 1000);
    intervals.push(setInterval(pollLivcash, 15 * 60 * 1000));
  }

  // ── Express Relais AIO: poll parcel statuses (no shipping side effects) ──
  async function runExpressRelaisSync(label: string) {
    try {
      const { db: dbInst } = await import("./db");
      const { carrierAccounts, orders: orderTable } = await import("@shared/schema");
      const { eq, and, sql, asc, gt } = await import("drizzle-orm");
      const { ExpressRelaisClient } = await import("./integrations/express-relais");
      const { storage: st } = await import("./storage");
      const { broadcastToStore } = await import("./sse");
      const accounts = await dbInst.select().from(carrierAccounts).where(
        sql`LOWER(REGEXP_REPLACE(${carrierAccounts.carrierName}, '[^a-zA-Z]', '', 'g')) = 'expressrelais'`
      );
      for (const account of accounts) {
        if (account.isActive === 0 || !account.apiKey || !account.apiSecret) continue;
        const storeId = account.storeId;
        const allowUnscopedLegacy = accounts.filter(a =>
          a.storeId === storeId && a.isActive !== 0 && a.apiKey && a.apiSecret
        ).length === 1;
        // Backfill missing delivery fees for already delivered Express Relais
        // parcels. Never overwrite a positive fee entered by the merchant.
        const deliveredWithoutFee = await dbInst.select({
          id: orderTable.id, customerCity: orderTable.customerCity,
        }).from(orderTable).where(and(
          eq(orderTable.storeId, storeId),
          sql`LOWER(REGEXP_REPLACE(COALESCE(NULLIF(TRIM(${orderTable.shippingProvider}), ''), ${orderTable.carrierName}, ''), '[^a-zA-Z]', '', 'g')) = 'expressrelais'`,
          sql`LOWER(TRIM(COALESCE(${orderTable.status}, ''))) IN ('delivered','livré','livrée','livré *','livrée *','livraison effectuée')`,
          sql`COALESCE(${orderTable.shippingCost}, 0) <= 0`
        )).limit(250);
        for (const shipped of deliveredWithoutFee) {
          const city = String(shipped.customerCity || "").toLowerCase()
            .normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g," ").trim();
          const isCasa = /^(casablanca|casa|dar beida|dar el beida)$/.test(city);
          const fee = isCasa ? 1800 : 2800; // centimes
          await dbInst.update(orderTable).set({shippingCost:fee}).where(and(
            eq(orderTable.id, shipped.id),
            sql`COALESCE(${orderTable.shippingCost},0) <= 0`
          ));
          broadcastToStore(storeId, "order_updated", {orderId:shipped.id,shippingCost:fee});
        }
        if (deliveredWithoutFee.length) console.info("[EXPRESS-RELAIS-FEE]", {storeId, updated:deliveredWithoutFee.length});
        // Only this transporter's parcels, scoped to the owning merchant.
        // Terminal deliveries are left untouched; returns/refusals are still
        // polled while they await final confirmation.
        const state: any = await dbInst.execute(sql`SELECT last_order_id FROM express_relais_sync_cursors WHERE account_id = ${account.id}`);
        const cursor = Number(state.rows?.[0]?.last_order_id ?? 0);
        const loadPage = (afterId: number) => dbInst.select({
          id: orderTable.id, orderNumber: orderTable.orderNumber,
          trackNumber: orderTable.trackNumber, status: orderTable.status,
          commentStatus: orderTable.commentStatus,
          carrierId: orderTable.carrierId,
        }).from(orderTable).where(and(
          eq(orderTable.storeId, storeId),
          sql`LOWER(REGEXP_REPLACE(COALESCE(NULLIF(TRIM(${orderTable.shippingProvider}), ''), ${orderTable.carrierName}, ''), '[^a-zA-Z]', '', 'g')) = 'expressrelais'`,
          gt(orderTable.id, afterId),
          sql`(${orderTable.carrierId} = ${account.id} OR (${orderTable.carrierId} IS NULL AND (${account.magasinId ?? null}::integer IS NULL OR ${orderTable.magasinId} = ${account.magasinId ?? null} OR (${allowUnscopedLegacy} AND ${orderTable.magasinId} IS NULL))))`,
          sql`LOWER(COALESCE(${orderTable.status}, '')) NOT IN ('delivered','livré','livrée','retour recu','retour reçu','returned','retourné','retournée')`
        )).orderBy(asc(orderTable.id)).limit(150);
        let parcels = await loadPage(cursor);
        if (!parcels.length && cursor > 0) parcels = await loadPage(0);
        if (!parcels.length) continue;
        const client = new ExpressRelaisClient({ login: account.apiKey, password: account.apiSecret, environment: "prod" });
        let updated = 0;
        let lastCheckedId = cursor;
        for (const parcel of parcels) {
          const previousCursor = lastCheckedId;
          lastCheckedId = parcel.id;
          try {
            // createAioOrder used idParcelClient=orderNumber, not trackNumber.
            const response: any = await client.getStatus(String(parcel.orderNumber || parcel.id));
            const verified = readExpressRelaisStatus(response, String(parcel.orderNumber || parcel.id));
            if (!verified) {
              console.warn("[EXPRESS-RELAIS-SYNC] Unverified response", {storeId,orderId:parcel.id});
              continue;
            }
            const { raw, status: nextStatus } = verified;
            if (parcel.carrierId == null) await st.updateOrder(parcel.id, {carrierId:account.id});
            // An unknown code/label must never modify the business status.
            if (!nextStatus) {
              console.info("[EXPRESS-RELAIS-SYNC] unmapped status", {storeId, orderId:parcel.id, raw:raw.slice(0,100)});
              if (raw !== parcel.commentStatus) {
                await st.updateOrder(parcel.id, {commentStatus: raw});
                broadcastToStore(storeId, "order_updated", {orderId:parcel.id, status:parcel.status, commentStatus:raw});
                updated++;
              }
              continue;
            }
            if (nextStatus === parcel.status && raw === parcel.commentStatus) continue;
            if (nextStatus !== parcel.status) await st.updateOrderStatus(parcel.id, nextStatus);
            if (raw !== parcel.commentStatus) await st.updateOrder(parcel.id, {commentStatus: raw});
            await st.createOrderFollowUpLog({
              orderId: parcel.id, agentId: null, agentName: "Express Relais Auto-Sync",
              note: `📦 Express Relais: ${raw} → ${nextStatus}`,
            });
            broadcastToStore(storeId, "order_updated", {orderId:parcel.id, status:nextStatus, commentStatus:raw});
            updated++;
          } catch (error:any) {
            console.warn("[EXPRESS-RELAIS-SYNC] tracking error", {storeId, orderId:parcel.id, error:String(error?.message || error).slice(0,140)});
            if (/401|403|WAF_BLOCKED/.test(String(error?.message || ""))) { lastCheckedId = previousCursor; break; }
          } finally {
            await new Promise(resolve => setTimeout(resolve, 300));
          }
        }
        if (lastCheckedId !== cursor) await dbInst.execute(sql`
          INSERT INTO express_relais_sync_cursors (account_id, last_order_id, updated_at)
          VALUES (${account.id}, ${lastCheckedId}, now())
          ON CONFLICT (account_id) DO UPDATE SET last_order_id = EXCLUDED.last_order_id, updated_at = now()
        `);
        console.info("[EXPRESS-RELAIS-SYNC]", {label, storeId, checked:parcels.length, updated});
      }
    } catch (error:any) {
      console.error("[EXPRESS-RELAIS-SYNC] failed", error?.message);
    }
  }
  if (runScheduledCarrierSync) {
    setTimeout(() => void runCarrierPollOnce("expressrelais", () => runExpressRelaisSync("initial")), 60 * 1000);
    const expressRelaisTimer = setInterval(() => void runCarrierPollOnce("expressrelais", () => runExpressRelaisSync("interval")), 15 * 60 * 1000);
    intervals.push(expressRelaisTimer);
  }

  // ── Auto Vitipsexpress status sync ─────────────────────────────────────────
  async function runVitipsSync(label: string) {
    try {
      const { storage: st } = await import('./storage');
      const { trackVitipsShipment } = await import('./services/carrier-service');
      const { db: dbInst } = await import('./db');
      const { carrierAccounts: caTable } = await import('@shared/schema');
      const { eq: eqFn } = await import('drizzle-orm');

      const accounts = await dbInst.select().from(caTable)
        .where(eqFn(caTable.carrierName, 'vitipsexpress'));

      for (const account of accounts) {
        const storeId = (account as any).storeId;
        const apiKey  = (account as any).apiKey;
        // Avoid full-store order hydration for scheduled carrier polling.
        const toSync = await st.getCarrierOrdersForSync(storeId, 'vitipsexpress');
        if (!toSync.length) continue;

        console.log(`[VITIPS-AUTO-SYNC][${label}] store=${storeId}: syncing ${toSync.length} orders`);
        // Circuit breaker per account: an unreachable carrier must not keep
        // dozens of 15-second HTTP requests alive during peak user traffic.
        // Successful responses (including empty tracking data) reset the streak.
        let consecutiveNetworkFailures = 0;
        for (const order of toSync) {
          try {
            const result = await trackVitipsShipment(order.trackNumber!, apiKey);
            const networkFailure = !!result.error &&
              /ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ECONNRESET|timeout|socket hang up/i.test(result.error);
            consecutiveNetworkFailures = networkFailure ? consecutiveNetworkFailures + 1 : 0;
            if (consecutiveNetworkFailures >= 3) {
              console.warn(`[VITIPS-AUTO-SYNC] store=${storeId}: carrier network unavailable (3 consecutive failures); deferring remaining parcels until next scheduled sync`);
              break;
            }
            if (result.status && result.status !== order.status) {
              await st.updateOrderStatus(order.id, result.status);
              await st.updateOrder(order.id, { commentStatus: result.rawStatus || result.status });
              await st.createOrderFollowUpLog({
                orderId:   order.id,
                agentId:   null,
                agentName: 'Vitipsexpress Auto-Sync',
                note:      `📦 Statut mis à jour automatiquement: ${result.rawStatus} → ${result.status}`,
              });
              console.log(`[VITIPS-AUTO-SYNC][${label}] Order #${(order as any).orderNumber} → ${result.rawStatus} (${result.status})`);
              try {
                const { broadcastToStore } = await import('./sse');
                broadcastToStore(storeId, 'order_updated', {
                  orderId: order.id,
                  status:  result.status,
                  commentStatus: result.rawStatus,
                });
              } catch {}
            }
          } catch (e: any) {
            console.error(`[VITIPS-AUTO-SYNC][${label}] Error for order ${(order as any).orderNumber}: ${e?.message}`);
          }
        }
      }
    } catch (err: any) {
      console.error(`[VITIPS-AUTO-SYNC][${label}] Error:`, err?.message);
    }
  }
  // Run once after 3 minutes on startup, then every 10 minutes
  if (runScheduledCarrierSync) {
    setTimeout(() => runCarrierPollOnce("vitips", () => runVitipsSync('initial')), 3 * 60 * 1000);
    const autoVitipsSync = setInterval(() => runCarrierPollOnce("vitips", () => runVitipsSync('interval')), 10 * 60 * 1000);
    intervals.push(autoVitipsSync);
  }

  // ── Auto Waselex status sync (polling — Waselex n'a pas de webhook) ────────
  async function runWaselexSync(label: string) {
    try {
      const { storage: st } = await import('./storage');
      const { trackWaselexShipments } = await import('./services/carrier-service');
      const { db: dbInst } = await import('./db');
      const { carrierAccounts: caTable } = await import('@shared/schema');
      const { eq: eqFn } = await import('drizzle-orm');

      const accounts = await dbInst.select().from(caTable)
        .where(eqFn(caTable.carrierName, 'waselex'));

      for (const account of accounts) {
        const storeId = (account as any).storeId;
        const apiKey  = (account as any).apiKey;
        if (!apiKey || account.isActive !== 1) continue;
        const allOrders = await st.getCarrierOrdersForSync(storeId, 'waselex');
        const toSync = allOrders.filter((o: any) =>
          o.trackNumber &&
          !['delivered', 'refused', 'Retour Recu'].includes(o.status || '')
        );
        if (!toSync.length) continue;

        console.log(`[WSLX-AUTO-SYNC][${label}] store=${storeId}: syncing ${toSync.length} orders (batch)`);
        const { results, error } = await trackWaselexShipments(toSync.map((o: any) => o.trackNumber!), apiKey);
        if (error === 'WASELEX_401') {
          console.error(`[WSLX-AUTO-SYNC][${label}] store=${storeId}: clé API invalide — reconnectez Waselex.`);
        } else if (error) {
          console.warn(`[WSLX-AUTO-SYNC][${label}] store=${storeId}: ${error} — remaining batches skipped; completed reads only.`);
        }
        for (const order of toSync) {
          try {
            const r = results.get(order.trackNumber!);
            if (!r) continue;
            if (r.rawStatus && r.rawStatus !== (order as any).commentStatus) {
              await st.updateOrder(order.id, { commentStatus: r.statusLabel || r.rawStatus });
            }
            // An outdated or partial carrier history must not move an already
            // returned parcel back to pickup. Preserve return/delivered stages
            // until Nearya confirms a newer meaningful state.
            const normalizeNearyaLabel = (v: unknown) => String(v || '').toLowerCase()
              .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const oldStatus = normalizeNearyaLabel(order.status);
            const nextStatus = normalizeNearyaLabel(r.status);
            const isReturnStage = /(retour|return)/.test(oldStatus);
            const isDeliveredStage = /(livre|delivered)/.test(oldStatus);
            const isEarlyStage = /(attente|ramass|ready|nouveau|confirme|expedie|transit|distribution)/.test(nextStatus)
              && !/(retour|return)/.test(nextStatus);
            if ((isReturnStage || isDeliveredStage) && isEarlyStage) {
              console.warn(`[NEARYA-AUTO-SYNC] ignoring stale regression store=${storeId} order=${order.id}`);
              continue;
            }
            if (r.status && r.status !== order.status) {
              await st.updateOrderStatus(order.id, r.status);
              await st.createOrderFollowUpLog({
                orderId:   order.id,
                agentId:   null,
                agentName: 'Waselex Auto-Sync',
                note:      `📦 Statut mis à jour automatiquement: ${r.statusLabel || r.rawStatus} → ${r.status}`,
              });
              console.log(`[WSLX-AUTO-SYNC][${label}] Order #${(order as any).orderNumber} → ${r.rawStatus} (${r.status})`);
              try {
                const { broadcastToStore } = await import('./sse');
                broadcastToStore(storeId, 'order_updated', {
                  orderId: order.id,
                  status:  r.status,
                  commentStatus: r.statusLabel || r.rawStatus,
                });
              } catch {}
            }
          } catch (e: any) {
            console.error(`[WSLX-AUTO-SYNC][${label}] Error for order ${(order as any).orderNumber}: ${e?.message}`);
          }
        }
      }
    } catch (err: any) {
      console.error(`[WSLX-AUTO-SYNC][${label}] Error:`, err?.message);
    }
  }
  // Run once after 4 minutes on startup, then every 20 minutes (doc Waselex: 15-30 min)
  if (runScheduledCarrierSync) {
    setTimeout(() => runCarrierPollOnce("waselex", () => runWaselexSync('initial')), 4 * 60 * 1000);
    const autoWaselexSync = setInterval(() => runCarrierPollOnce("waselex", () => runWaselexSync('interval')), 20 * 60 * 1000);
    intervals.push(autoWaselexSync);
  }

  // ── Meta Ads: import yesterday's spend once a day ─────────────────────────
  // A trailing window is re-read every run on purpose: Meta restates spend for
  // up to 72h, and the upsert overwrites on (store, date, campaign) so this
  // corrects itself instead of accumulating.
  async function runMetaAdsSync(label: string) {
    try {
      const { storage: st } = await import("./storage");
      const { db: dbInst } = await import('./db');
      const { storeIntegrations } = await import('@shared/schema');
      const { eq: eqFn, and: andFn } = await import('drizzle-orm');
      const { fetchMetaDailySpend } = await import('./services/meta-ads');

      const rows = await dbInst.select().from(storeIntegrations)
        .where(andFn(eqFn(storeIntegrations.type, 'ads'), eqFn(storeIntegrations.provider, 'meta')));

      for (const row of rows as any[]) {
        if (row.isActive === 0) continue;
        let creds: any = {};
        try { creds = JSON.parse(row.credentials || '{}'); } catch { continue; }
        if (!creds.adAccountId || !creds.accessToken) continue;

        const until = new Date();
        const since = new Date(until.getTime() - 3 * 86400000);
        const fmt = (d: Date) =>
          `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

        // Every configured ad account, not just the first — a merchant can run
        // several under one Business Manager and missing one under-reports the
        // ad budget.
        const accountIds: string[] = Array.isArray(creds.adAccountIds) && creds.adAccountIds.length
          ? creds.adAccountIds
          : [creds.adAccountId];

        let spendCount = 0, savedTotal = 0;
        let error: string | null = null;

        for (const acct of accountIds) {
          const r = await fetchMetaDailySpend(acct, creds.accessToken, fmt(since), fmt(until));
          if (r.error && !r.rows.length) { error = `${acct}: ${r.error}`; continue; }
          spendCount += r.rows.length;
          savedTotal += await st.upsertMetaAdSpend(row.storeId, r.rows, acct);
          await new Promise(res => setTimeout(res, 800));
        }

        const spend = { length: spendCount } as { length: number };
        if (error && !spendCount) {
          console.error(`[META-SYNC][${label}] store=${row.storeId}: ${error}`);
        } else {
          console.log(`[META-SYNC][${label}] store=${row.storeId}: ${savedTotal} row(s) from ${accountIds.length} account(s)`);
        }

        // Record the outcome so the Publicités page can show a revoked token
        // rather than quietly serving stale spend.
        try {
          creds.lastSyncAt = new Date().toISOString();
          creds.lastSyncRows = spend.length;
          creds.lastError = (error && !spend.length) ? error : null;
          await dbInst.update(storeIntegrations)
            .set({ credentials: JSON.stringify(creds) })
            .where(eqFn(storeIntegrations.id, row.id));
        } catch {}

        await new Promise(r => setTimeout(r, 1500));
      }
    } catch (err: any) {
      console.error(`[META-SYNC][${label}] Error:`, err?.message);
    }
  }
  // The import can take longer than its cadence when many ad accounts exist.
  // Avoid overlapping spend imports without changing any accounting semantics.
  let metaSyncRunning = false;
  async function runMetaAdsSyncOnce(label: string): Promise<void> {
    if (metaSyncRunning) {
      console.warn("[META-SYNC] Previous run still active; skipping overlapping tick");
      return;
    }
    metaSyncRunning = true;
    try { await runMetaAdsSync(label); }
    finally { metaSyncRunning = false; }
  }
  setTimeout(() => { void runMetaAdsSyncOnce('initial'); }, 3 * 60 * 1000);
  const autoMetaSync = setInterval(() => { void runMetaAdsSyncOnce('interval'); }, 6 * 60 * 60 * 1000);
  intervals.push(autoMetaSync);

  // ── Nearya Express: poll GET /docParcelStatus/v1 per parcel ───────────────
  // No bulk endpoint and no documented webhook, so parcels are polled one by
  // one. Only non-terminal orders are touched, and the calls are spaced out so
  // a merchant with a few hundred open parcels doesn't hammer their API.
  async function runNearyaSync(label: string) {
    try {
      const { db: dbInst } = await import('./db');
      const { carrierAccounts: caTable } = await import('@shared/schema');
      const { eq: eqFn } = await import('drizzle-orm');
      const { trackNearyaParcel, getNearyaShippingCost } = await import('./services/carrier-service');
      const { storage: st } = await import("./storage");

      const { sql: sqlFn } = await import('drizzle-orm');
      const accounts = await dbInst.select().from(caTable)
        .where(sqlFn`LOWER(TRIM(${caTable.carrierName})) = 'nearya'`);

      for (const account of accounts) {
        const storeId   = (account as any).storeId;
        const apiKey    = (account as any).apiKey;
        const apiSecret = (account as any).apiSecret;
        if (!apiKey || !apiSecret) continue;

        const allOrders = await st.getCarrierOrdersForSync(storeId, 'nearya');

        // Fee backfill is intentionally separate from status polling:
        // polling excludes terminal rows, while monthly fee reporting needs
        // delivered/refused/returned Nearya orders too.
        const missingFeeOrders = await st.getNearyaOrdersMissingShippingCost(storeId);
        let feesUpdated = 0;
        for (const order of missingFeeOrders) {
          const fee = getNearyaShippingCost(order.customerCity);
          await st.updateOrder(order.id, { shippingCost: fee });
          feesUpdated++;
          try {
            const { broadcastToStore } = await import('./sse');
            broadcastToStore(storeId, 'order_updated', {
              orderId: order.id,
              shippingCost: fee,
            });
          } catch {}
        }
        if (feesUpdated > 0) {
          console.log(`[NEARYA-FEE][${label}] store=${storeId}: filled ${feesUpdated} missing delivery fee(s)`);
        }

        // Nearya safety rule:
        // "préfacture" is a carrier billing state, not a delivery regression.
        // Historical Nearya orders that were incorrectly moved from delivered
        // to préfacture are restored to delivered. From now on a delivered
        // order is terminal for Nearya polling and can never regress to it.
        const nearyaPrefacture = allOrders.filter((o: any) => {
          if (o.shippingProvider !== 'nearya') return false;
          const s = String(o.status || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
          return s === 'prefacture';
        });
        for (const order of nearyaPrefacture) {
          await st.updateOrderStatus(order.id, 'delivered');
          await st.createOrderFollowUpLog({
            orderId: order.id,
            agentId: null,
            agentName: 'Nearya Auto-Sync',
            note: '📦 Correction Nearya: préfacture → delivered (préfacture = état de facturation, ne doit pas annuler une livraison)',
          });
          try {
            const { broadcastToStore } = await import('./sse');
            broadcastToStore(storeId, 'order_updated', {
              orderId: order.id, status: 'delivered', commentStatus: (order as any).commentStatus,
            });
          } catch {}
        }
        if (nearyaPrefacture.length) {
          console.log(`[NEARYA-AUTO-SYNC][${label}] store=${storeId}: restored ${nearyaPrefacture.length} préfacture order(s) to delivered`);
        }

        // Recently delivered parcels must still be monitored: Nearya can
        // subsequently change LIVRÉ to RETOUR READY (REMPLACÉ). Storage limits
        // delivered rows to a rolling 45-day window to avoid unbounded polling.
        const toSync = allOrders.filter((o: any) =>
          o.trackNumber &&
          !['Retour Recu', 'Retour Reçu'].includes(o.status || '') &&
          !String(o.status || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes('prefacture')
        );
        if (!toSync.length) continue;

        console.log(`[NEARYA-AUTO-SYNC][${label}] store=${storeId}: polling ${toSync.length} parcel(s)`);
        for (const order of toSync) {
          try {
            const r = await trackNearyaParcel((order as any).trackNumber!, {
              apiKey, apiSecret,
              businessId: (() => {
                try { return (account as any).settings?.nearyaBusinessId || (account as any).carrierStoreName || undefined; }
                catch { return undefined; }
              })(),
            });
            if (r.error === 'NEARYA_401') {
              console.error(`[NEARYA-AUTO-SYNC][${label}] store=${storeId}: identifiants invalides — reconnectez Nearya.`);
              break;
            }
            if (r.error) {
              console.warn(`[NEARYA-AUTO-SYNC][${label}] store=${storeId} order=${(order as any).orderNumber}: tracking failed: ${r.error}`);
              // Preserve all parcel statuses and let the next scheduled run
              // resume; never hammer a rate-limited or unreachable NearYa API.
              if (/^NEARYA_(COOLDOWN|UNAVAILABLE):/.test(r.error)) break;
              continue;
            }
            const carrierStatusChanged = !!r.label && r.label !== (order as any).commentStatus;
            if (carrierStatusChanged) {
              // Always preserve and expose Nearya's exact delivery label, even
              // when it has no platform-level equivalent yet.
              await st.updateOrder(order.id, { commentStatus: r.label });
              await st.createOrderFollowUpLog({
                orderId: order.id,
                agentId: null,
                agentName: 'Nearya Auto-Sync',
                note: `📦 Nearya: ${r.label}`,
              });
              try {
                const { broadcastToStore } = await import('./sse');
                broadcastToStore(storeId, 'order_updated', {
                  orderId: order.id, status: r.status || order.status, commentStatus: r.label,
                });
              } catch {}
            }
            // A prior LIVRÉ must never be reversed by a stale pickup/refusal
            // or a billing state. Only a carrier-confirmed return stage is a
            // permitted post-delivery transition.
            const previous = String(order.status || '').toLowerCase()
              .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const incoming = String(r.status || '').toLowerCase()
              .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const wasDelivered = /^(delivered|livre|livree|livraison effectuee|remis au client|livre au client)/.test(previous);
            const isReturn = /retour|return|returned|retourne/.test(incoming);
            if (wasDelivered && !isReturn) {
              if (r.status && r.status !== order.status) {
                console.warn(`[NEARYA-AUTO-SYNC] preserved delivered order=${order.id} (carrier label=${r.label})`);
              }
              continue;
            }
            // r.status is only the safe internal bucket. The raw carrier label
            // above remains visible for every Nearya delivery status.
            if (r.status && r.status !== order.status) {
              await st.updateOrderStatus(order.id, r.status);
              await st.createOrderFollowUpLog({
                orderId:   order.id,
                agentId:   null,
                agentName: 'Nearya Auto-Sync',
                note:      `📦 Statut mis à jour automatiquement: ${r.label} → ${r.status}`,
              });
              console.log(`[NEARYA-AUTO-SYNC][${label}] Order #${(order as any).orderNumber} → ${r.label} (${r.status})`);
              try {
                const { broadcastToStore } = await import('./sse');
                broadcastToStore(storeId, 'order_updated', {
                  orderId: order.id, status: r.status, commentStatus: r.label,
                });
              } catch {}
            }
          } catch (e: any) {
            console.error(`[NEARYA-AUTO-SYNC][${label}] Error for order ${(order as any).orderNumber}: ${e?.message}`);
          }
          await new Promise(res => setTimeout(res, 250));
        }
      }
    } catch (err: any) {
      console.error(`[NEARYA-AUTO-SYNC][${label}] Error:`, err?.message);
    }
  }
  if (runScheduledCarrierSync) {
    setTimeout(() => runCarrierPollOnce("nearya", () => runNearyaSync('initial')), 5 * 60 * 1000);
    const autoNearyaSync = setInterval(() => runCarrierPollOnce("nearya", () => runNearyaSync('interval')), 20 * 60 * 1000);
    intervals.push(autoNearyaSync);
  }

  // Ozon Express delivers status via WEBHOOK only — polling endpoints return auth errors.
  // No polling job registered; statuses update automatically via
  // POST /api/webhooks/shipping/ozonexpress/:storeId.

  setTimeout(() => {
    autoStartBaileys().catch(err =>
      console.error('[Baileys] autoStart failed (non-fatal):', err.message)
    );
  }, 30000); // wait 30s after server starts

  setTimeout(() => {
    autoStartDevices().catch(err =>
      console.error('[Devices] autoStart failed (non-fatal):', err.message)
    );
  }, 35000); // wait 35s after server starts

  // ── WA queue guard — clear every 5 min unconditionally ──────────────────────
  setInterval(() => {
    try {
      const { clearQueue } = require('./baileys-service');
      clearQueue?.();
    } catch {}
  }, 5 * 60 * 1000); // clear queue every 5 min

  // ── Google Sheets polling — never overlap runs for the same integration type.
  // Slow Google API responses can otherwise stack new 5-minute jobs on top
  // of old ones and amplify DB and event-loop load during peak traffic.
  let gsheetsOAuthRunning = false;
  async function runGsheetsOAuthOnce(): Promise<void> {
    if (gsheetsOAuthRunning) {
      console.warn("[GSHEETS-CRON] Previous run still active; skipping overlapping tick");
      return;
    }
    gsheetsOAuthRunning = true;
    try { await syncAllGoogleSheets(); }
    catch (err: any) { console.error("[GSHEETS-CRON] Error:", err?.message); }
    finally { gsheetsOAuthRunning = false; }
  }
  const gsheetsSync = setInterval(() => { void runGsheetsOAuthOnce(); }, 5 * 60 * 1000);
  intervals.push(gsheetsSync);

  let gsheetsPublicRunning = false;
  async function runGsheetsPublicOnce(label: string): Promise<void> {
    if (gsheetsPublicRunning) {
      console.warn(`[GSHEETS-PUBLIC-CRON] Previous run still active; skipping ${label} tick`);
      return;
    }
    gsheetsPublicRunning = true;
    const startTime = Date.now();
    try {
      await syncAllPublicSheets();
      console.log(`[GSHEETS-PUBLIC-CRON] ${label} complete in ${Date.now() - startTime}ms`);
    } catch (err: any) {
      console.error(`[GSHEETS-PUBLIC-CRON] ${label} failed:`, err?.message);
    } finally {
      gsheetsPublicRunning = false;
    }
  }
  const GSHEETS_CRON_INTERVAL_MS = 5 * 60 * 1000;
  setTimeout(() => { void runGsheetsPublicOnce("Initial sync"); }, 30_000);
  const gsheetsPublicSync = setInterval(() => {
    void runGsheetsPublicOnce("Tick");
  }, GSHEETS_CRON_INTERVAL_MS);
  intervals.push(gsheetsPublicSync);
  console.log(`[GSHEETS-PUBLIC-CRON] Registered — initial sync in 30s, then every ${GSHEETS_CRON_INTERVAL_MS / 1000}s`);

  // ── Event-loop delay monitor: detect Node.js saturation independently of DB.
  // Samples every second, reports once per minute, and never exposes user data.
  let loopExpectedAt = Date.now() + 1000;
  let loopMaxDelayMs = 0;
  const loopMonitor = setInterval(() => {
    const now = Date.now();
    const delay = Math.max(0, now - loopExpectedAt);
    loopMaxDelayMs = Math.max(loopMaxDelayMs, delay);
    loopExpectedAt = now + 1000;
  }, 1000);
  intervals.push(loopMonitor);
  const loopReport = setInterval(() => {
    const delayMs = loopMaxDelayMs;
    loopMaxDelayMs = 0;
    const mem = process.memoryUsage();
    const rssMb = Math.round(mem.rss / 1048576);
    if (delayMs >= 200 || rssMb >= 1024 || pool.waitingCount > 0) {
      console.warn("[PERF-RUNTIME]", JSON.stringify({
        eventLoopMaxDelayMs: delayMs,
        rssMb,
        heapUsedMb: Math.round(mem.heapUsed / 1048576),
        externalMb: Math.round(mem.external / 1048576),
        arrayBuffersMb: Math.round(mem.arrayBuffers / 1048576),
        dbPoolTotal: pool.totalCount,
        dbPoolIdle: pool.idleCount,
        dbPoolWaiting: pool.waitingCount,
      }));
    }
  }, 60_000);
  intervals.push(loopReport);

  // ── Memory monitor — log every 2 min, GC + clear WA queue if heap > 400 MB ──
  setInterval(() => {
    const mem = process.memoryUsage();
    const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);
    const rssM = Math.round(mem.rss / 1024 / 1024);
    console.log(`[Memory] Heap: ${heapUsedMB}MB RSS: ${rssM}MB`);
    if (heapUsedMB > 400) {
      console.warn(`[Memory] High memory ${heapUsedMB}MB — clearing WA queue`);
      if (global.gc) global.gc();
      try {
        const { clearQueue } = require('./whatsapp-service');
        clearQueue?.();
      } catch {}
    }
  }, 2 * 60 * 1000);

  // ── Daily promotion of "Confirmé Reporté" → "Confirmé" at 06:00 Casablanca ──
  // We don't hardcode UTC offsets (Morocco's offset has historically shifted for
  // Ramadan). Instead we ask Intl what the current hour and date are in
  // Africa/Casablanca, fire when hour=6, and use the Casablanca calendar day as
  // the dedupe key so multiple ticks inside 06:00–06:59 only run once.
  // The SQL UPDATE itself is idempotent (clears scheduled_for), so this guard
  // is mostly a cheap-skip optimization.
  const { promoteScheduledOrders } = await import("./cron/promote-scheduled");
  const { casablancaToday, casablancaHour } = await import("./utils/casablanca-time");
  let lastPromoteDay: string | null = null;
  setInterval(async () => {
    if (casablancaHour() !== 6) return;
    const day = casablancaToday();
    if (lastPromoteDay === day) return;
    lastPromoteDay = day;
    try {
      await promoteScheduledOrders();
    } catch (err: any) {
      console.error("[CRON-PROMOTE] Failed:", err?.message ?? err);
    }
  }, 30 * 60 * 1000);

  // Also run once on boot so any orders whose scheduled_for already passed
  // (e.g. because the server was down at 06:00) get promoted right away.
  promoteScheduledOrders().catch((err: any) =>
    console.error("[CRON-PROMOTE] Boot-time run failed:", err?.message ?? err),
  );

  // ── TajerDrop: expire inactive accepted offers at 04:00 Casablanca ─────────
  // A request is considered inactive when its Seller generated no lead for the
  // approved product during the seven days following acceptance.
  let lastTajerDropOfferExpiryDay: string | null = null;
  setInterval(async () => {
    if (casablancaHour() !== 4) return;
    const day = casablancaToday();
    if (lastTajerDropOfferExpiryDay === day) return;
    lastTajerDropOfferExpiryDay = day;
    try {
      await expireInactiveTajerDropOfferRequests();
    } catch (err: any) {
      console.error("[TAJERDROP-OFFER-EXPIRY] Failed:", err?.message ?? err);
    }
  }, 30 * 60 * 1000);

  // Boot-time catch-up ensures missed cron windows do not leave stale stock
  // access when the server was offline overnight.
  expireInactiveTajerDropOfferRequests().catch((err: any) =>
    console.error("[TAJERDROP-OFFER-EXPIRY] Boot-time run failed:", err?.message ?? err),
  );
})();
