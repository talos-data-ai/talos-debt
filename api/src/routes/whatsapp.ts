/**
 * A company's own WhatsApp number (Talos as a Meta Tech Provider, 0013).
 *   GET  /api/whatsapp              where it stands (everyone can read)
 *   POST /api/whatsapp/connect      finish Meta's sign-up window (owners and admins)
 *   POST /api/whatsapp/retry        try the failed steps again (owners and admins)
 *   POST /api/whatsapp/disconnect   stop using the number in Talos (owners and admins)
 *   POST /api/whatsapp/stops        where Meta's window was closed or failed (owners and admins)
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireRole, tenantOf } from '../auth.js';
import { withTenant } from '../db.js';
import { parseOr400 } from '../validation.js';
import type { Mailer } from '../login/mailer.js';
import {
  ConnectError, connectWhatsApp, disconnectWhatsApp, loadConnection, recordSignupStop, retryConnection, type ConnectDeps,
} from '../whatsapp/connect.js';

const OWNER_ROLES = ['owner', 'admin'] as const;

// Meta's ids are digits; the code is an opaque string Meta returns to the browser once.
const connectBody = z.object({
  code: z.string().min(1).max(2000),
  waba_id: z.string().regex(/^[0-9]{5,30}$/, 'must be Meta\'s account id').or(z.string().regex(/^FAKE_[A-Z0-9_]{1,40}$/)),
  phone_number_id: z.string().regex(/^[0-9]{5,30}$/, 'must be Meta\'s number id').or(z.string().regex(/^FAKE_[A-Z0-9_]{1,40}$/)),
  coexistence: z.boolean().default(false),
});

const stopBody = z.object({
  outcome: z.enum(['cancelled', 'error', 'blocked']),
  // Meta's name for the screen (current_step), for example PHONE_NUMBER_VERIFICATION.
  step: z.string().regex(/^[A-Z0-9_]{1,80}$/, 'must be Meta\'s step name').optional(),
  message: z.string().trim().min(1).max(300).optional(),
});

const STATUS: Record<ConnectError['code'], number> = {
  not_configured: 503,
  meta_failed: 502,
  number_taken: 409,
  nothing_to_retry: 409,
};

function refuse(reply: FastifyReply, err: unknown) {
  if (err instanceof ConnectError) {
    return reply.code(STATUS[err.code]).send({ error: err.code, message: err.metaMessage ?? err.message });
  }
  throw err;
}

export function whatsappRoutes(app: FastifyInstance, deps: ConnectDeps & { mailer: Mailer }) {
  app.get('/api/whatsapp', async (req) =>
    withTenant(deps.pool, tenantOf(req.user!), (db) =>
      loadConnection(db, deps.config, (OWNER_ROLES as readonly string[]).includes(req.user!.role), deps.now()),
    ),
  );

  app.post('/api/whatsapp/stops', { preHandler: requireRole(OWNER_ROLES) }, async (req, reply) => {
    const body = parseOr400(stopBody, req.body, reply);
    if (!body) return;
    await recordSignupStop(deps, tenantOf(req.user!), body);
    return reply.code(204).send();
  });

  app.post('/api/whatsapp/connect', { preHandler: requireRole(OWNER_ROLES) }, async (req, reply) => {
    const body = parseOr400(connectBody, req.body, reply);
    if (!body) return;
    // FAKE_ ids belong to the pretend Meta only.
    if (deps.config.WHATSAPP_CONNECT === 'meta' && (body.waba_id.startsWith('FAKE_') || body.phone_number_id.startsWith('FAKE_'))) {
      return reply.code(400).send({ error: 'bad_request', message: 'waba_id: must be Meta\'s account id' });
    }
    try {
      return await connectWhatsApp(deps, tenantOf(req.user!), body);
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.post('/api/whatsapp/retry', { preHandler: requireRole(OWNER_ROLES) }, async (req, reply) => {
    try {
      return await retryConnection(deps, tenantOf(req.user!));
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.post('/api/whatsapp/disconnect', { preHandler: requireRole(OWNER_ROLES) }, async (req, reply) => {
    try {
      return await disconnectWhatsApp(deps, tenantOf(req.user!));
    } catch (err) {
      return refuse(reply, err);
    }
  });
}
