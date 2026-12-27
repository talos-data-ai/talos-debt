import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import { trustProxyOption, type Config } from './config.js';
import { logRequest } from './logging.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { debtorRoutes } from './routes/debtors.js';
import { documentRoutes } from './routes/documents.js';
import { enforceabilityRoutes } from './routes/enforceability.js';
import { importRoutes } from './routes/imports.js';
import { legalRoutes } from './routes/legal.js';
import { ChromiumPdfRenderer, type PdfRenderer } from './legal/pdf.js';
import { UPLOAD_LIMITS } from './routes/upload.js';
import { najizRoutes } from './routes/najiz.js';
import { contactRoutes } from './routes/contact.js';
import { onboardingRoutes, signUpRoutes } from './routes/onboarding.js';
import { LocalDiskStorage, type FileStorage } from './storage/storage.js';
import { messageRoutes } from './routes/messages.js';
import { conversationRoutes } from './routes/conversation.js';
import { paymentRoutes } from './routes/payments.js';
import { reminderRoutes } from './routes/reminders.js';
import { workspaceRoutes } from './routes/workspace.js';
import { createLlm, type LlmClient } from './ai/llm.js';
import { webhookRoutes } from './routes/webhooks.js';
import { billingRoutes, billingWebhookRoutes, fakeGatewayRoutes } from './routes/billing.js';
import type { BillingDeps } from './billing/billing.js';
import type { PaymentGateway } from './billing/gateway.js';
import { loadPricing, type Pricing } from './billing/pricing.js';
import { createGateway } from './billing/setup.js';
import { createZatca, type ZatcaClient } from './billing/zatca/client.js';
import { invoiceRoutes } from './routes/invoices.js';
import { createMailer, type Mailer } from './login/mailer.js';
import { loginRoutes, type RateLimiter } from './login/routes.js';
import { authenticate } from './login/session.js';
import { MetaCloudSender, type WhatsAppSender } from './whatsapp/client.js';
import { createMetaConnect, type MetaConnect } from './whatsapp/meta-connect.js';
import { whatsappRoutes } from './routes/whatsapp.js';

export interface AppDeps {
  /** WhatsApp sender; defaults to Meta when WHATSAPP_TOKEN is set. Tests pass a fake. */
  whatsapp?: WhatsAppSender;
  /** Clock, so tests can check working hours. */
  now?: () => Date;
  /** Worker connection (talos_worker). Without it the WhatsApp webhook is not mounted. */
  workerPool?: pg.Pool;
  /** AI model; defaults to the configured provider. Tests pass a fake. */
  llm?: LlmClient;
  /** Process webhook events before answering Meta (tests only). */
  processWebhooksInline?: boolean;
  /** Where uploaded files go. server.ts passes the configured one; tests pass a temporary folder. */
  storage?: FileStorage;
  /** Sends login emails; defaults to the configured one. Tests pass a fake. */
  mailer?: Mailer;
  /** Prints the filing pack; defaults to Chromium. */
  pdf?: PdfRenderer;
  /** Login attempt limiter; tests pass a generous one. */
  loginLimiter?: RateLimiter;
  /** Contact form limiter (website). */
  contactLimiter?: RateLimiter;
  /** Sign-up limiter, per address. */
  signUpLimiter?: RateLimiter;
  /** Payment provider; defaults to PAYMENT_DRIVER. Tests pass a fake. */
  gateway?: PaymentGateway;
  /** Prices; default from PRICING_FILE. */
  pricing?: Pricing | null;
  /** Tax invoices (7.8): ZATCA, or null to make invoices without sending them. Default from ZATCA_MODE. */
  zatca?: ZatcaClient | null;
  /** Meta's calls when a company connects its own number. Default from WHATSAPP_CONNECT. */
  metaConnect?: MetaConnect;
}

export function buildApp(config: Config, pool: pg.Pool, deps: AppDeps = {}): FastifyInstance {
  // Fastify logs method, URL and status only, never request bodies (debtor data).
  const app = Fastify({
    logger: config.NODE_ENV === 'test' ? false : { level: config.LOG_LEVEL, serializers: { req: logRequest } },
    // Only the proxy named in TRUST_PROXY may say who the visitor is (X-Forwarded-For);
    // the login, sign-up and contact limits count per visitor address (req.ip).
    trustProxy: trustProxyOption(config),
  });

  const whatsapp =
    deps.whatsapp ??
    // Talos's own token for its own number; numbers companies connect send with their own token.
    (config.WHATSAPP_TOKEN || config.WHATSAPP_CONNECT === 'meta'
      ? new MetaCloudSender(config.WHATSAPP_TOKEN ?? '', config.WHATSAPP_API_VERSION)
      : undefined);
  const now = deps.now ?? (() => new Date());
  const metaConnect = deps.metaConnect ?? createMetaConnect(config);
  const outbound = { pool, config, sender: whatsapp, now };
  const llm = deps.llm ?? createLlm(config);

  if (!deps.storage && config.STORAGE_DRIVER !== 'local') {
    throw new Error('Pass the storage from createStorage(config) when STORAGE_DRIVER is not local.');
  }
  const storage = deps.storage ?? new LocalDiskStorage(config.STORAGE_LOCAL_DIR);
  const files = { pool, storage, config };
  const pdf = deps.pdf ?? new ChromiumPdfRenderer();
  app.addHook('onClose', async () => pdf.close());

  app.get('/health', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'database_unavailable' });
    }
  });

  // Login, logout, forgot and reset password: before a user is known.
  const mailer = deps.mailer ?? createMailer(config);
  app.register(async (open) => {
    loginRoutes(open, { pool, config, mailer, limiter: deps.loginLimiter });
    signUpRoutes(open, { pool, config, limiter: deps.signUpLimiter });
  });

  // Subscription payments (7.6).
  const gateway = deps.gateway ?? createGateway(config);
  const pricing = deps.pricing !== undefined ? deps.pricing : loadPricing(config);
  const zatca = deps.zatca !== undefined ? deps.zatca : createZatca(config);
  const billing: BillingDeps = { pool, workerPool: deps.workerPool, config, gateway, pricing, mailer, zatca, now };
  if (gateway?.name === 'fake' && config.NODE_ENV !== 'production') {
    app.register(async (open) => fakeGatewayRoutes(open));
  }

  // The website's contact form: no login, its own body parser, emailed to Talos.
  app.register(async (site) => contactRoutes(site, { config, mailer, limiter: deps.contactLimiter }));

  // Everything else under /api needs a logged-in user of a client.
  app.register(async (api) => {
    // File uploads: one file per request. Field values must come before the file.
    await api.register(multipart, { limits: { ...UPLOAD_LIMITS, fileSize: config.MAX_UPLOAD_MB * 1024 * 1024 } });
    api.addHook('preHandler', authenticate(pool, config));
    dashboardRoutes(api, pool);
    paymentRoutes(api, pool);
    messageRoutes(api, outbound);
    conversationRoutes(api, outbound);
    reminderRoutes(api, pool);
    workspaceRoutes(api, { pool, login: { pool, config, mailer } });
    debtorRoutes(api, pool);
    importRoutes(api, files);
    documentRoutes(api, files);
    enforceabilityRoutes(api, { pool, config });
    legalRoutes(api, { pool, storage, pdf });
    najizRoutes(api, pool);
    onboardingRoutes(api, { pool, storage, config, now });
    billingRoutes(api, billing);
    invoiceRoutes(api, { ...billing, pdf });
    whatsappRoutes(api, { pool, config, meta: metaConnect, now, mailer });
  });

  // Meta's webhook: no user login; requests are checked by signature instead.
  if (deps.workerPool) {
    const inbound = { pool, workerPool: deps.workerPool, config, sender: whatsapp, llm, now, storage };
    app.register(async (hooks) => webhookRoutes(hooks, inbound, { processInline: deps.processWebhooksInline }));
    const workerPool = deps.workerPool;
    app.register(async (hooks) => billingWebhookRoutes(hooks, { ...billing, workerPool }));
  }

  app.setErrorHandler((err, req, reply) => {
    req.log.error({ err }, 'request failed');
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.code(e.statusCode).send({ error: 'bad_request', message: e.message ?? 'Bad request' });
    }
    return reply.code(500).send({ error: 'internal_error', message: 'Something went wrong' });
  });

  return app;
}
