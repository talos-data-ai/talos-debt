/**
 * What the API's log says about each request: method, path, host and the
 * visitor's address. Never the request body (debtor data), and never anything
 * after "?" in the address: some links carry one-time tokens there (password
 * reset and invitations: GET /api/auth/reset?token=...), and tokens never go
 * into a log.
 */
import type { FastifyRequest } from 'fastify';

export function logRequest(req: FastifyRequest) {
  return {
    method: req.method,
    url: (req.url ?? '').split('?')[0],
    host: req.host,
    remoteAddress: req.ip,
  };
}
