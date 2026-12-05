import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { REVIEWER_ROLES, requireRole, tenantOf } from '../auth.js';
import { dropHeld, sendHeldByStaff } from '../agent/held.js';
import { ReplyBlocked, conversationState, setAssistant, staffReply } from '../agent/staff.js';
import { idParam, parseOr400 } from '../validation.js';
import { SendBlocked, type OutboundDeps } from '../whatsapp/outbound.js';

const replyBody = z.object({ text: z.string().trim().min(1, 'Write a message').max(1000, 'Keep the message under 1000 characters') });
const assistantBody = z.object({ on: z.boolean() });
const heldBody = z.object({ text: z.string().trim().min(1, 'Write a message').max(1000, 'Keep the message under 1000 characters').optional() });

const STATUS: Record<string, number> = {
  not_found: 404,
  window_closed: 409,
  wording_not_allowed: 400,
  held_not_waiting: 409,
  outside_working_hours: 409,
  debtor_not_contactable: 409,
  not_configured: 503,
  payment_needed: 402,
  trial_ended: 402,
  subscription_ended: 402,
};

/**
 * Staff answering a debtor by hand (1.15):
 *   GET  /api/debtors/:id/conversation  who answers, and whether a reply can go out now
 *   POST /api/debtors/:id/reply         send a reply typed by staff (takes the conversation over)
 *   POST /api/debtors/:id/assistant     { on: false } take over, { on: true } hand back to the assistant
 * And the assistant's replies held outside working hours (1.11):
 *   POST /api/held-replies/:id/send     send it now, as it is or edited ({ text })
 *   POST /api/held-replies/:id/drop     do not send it
 */
export function conversationRoutes(app: FastifyInstance, deps: OutboundDeps) {
  app.get('/api/debtors/:id/conversation', async (req, reply) => {
    const p = parseOr400(idParam, req.params, reply);
    if (!p) return;
    const state = await conversationState(deps, tenantOf(req.user!), p.id);
    if (!state) return reply.code(404).send({ error: 'not_found', message: 'Debtor not found' });
    return state;
  });

  app.post('/api/debtors/:id/reply', { preHandler: requireRole(REVIEWER_ROLES) }, async (req, reply) => {
    const p = parseOr400(idParam, req.params, reply);
    if (!p) return;
    const body = parseOr400(replyBody, req.body ?? {}, reply);
    if (!body) return;
    try {
      const result = await staffReply(deps, tenantOf(req.user!), p.id, body.text);
      if (result.status === 'failed') return reply.code(502).send({ ...result, error: 'send_failed', message: 'WhatsApp did not accept the message' });
      return result;
    } catch (err) {
      if (err instanceof SendBlocked || err instanceof ReplyBlocked) {
        return reply.code(STATUS[err.code] ?? 409).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  app.post('/api/debtors/:id/assistant', { preHandler: requireRole(REVIEWER_ROLES) }, async (req, reply) => {
    const p = parseOr400(idParam, req.params, reply);
    if (!p) return;
    const body = parseOr400(assistantBody, req.body ?? {}, reply);
    if (!body) return;
    const state = await setAssistant(deps, tenantOf(req.user!), p.id, body.on);
    if (!state) return reply.code(404).send({ error: 'not_found', message: 'Debtor not found' });
    return state;
  });

  app.post('/api/held-replies/:id/send', { preHandler: requireRole(REVIEWER_ROLES) }, async (req, reply) => {
    const p = parseOr400(idParam, req.params, reply);
    if (!p) return;
    const body = parseOr400(heldBody, req.body ?? {}, reply);
    if (!body) return;
    try {
      const result = await sendHeldByStaff(deps, tenantOf(req.user!), p.id, body.text);
      if (result.status === 'failed') return reply.code(502).send({ ...result, error: 'send_failed', message: 'WhatsApp did not accept the message' });
      return result;
    } catch (err) {
      if (err instanceof SendBlocked || err instanceof ReplyBlocked) {
        return reply.code(STATUS[err.code] ?? 409).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  app.post('/api/held-replies/:id/drop', { preHandler: requireRole(REVIEWER_ROLES) }, async (req, reply) => {
    const p = parseOr400(idParam, req.params, reply);
    if (!p) return;
    const result = await dropHeld(deps, tenantOf(req.user!), p.id);
    if (result === 'not_found') return reply.code(404).send({ error: 'not_found', message: 'Reply not found' });
    if (result === 'not_waiting') return reply.code(409).send({ error: 'held_not_waiting', message: 'This reply was already sent, dropped or replaced' });
    return { status: 'dropped' };
  });
}
