/**
 * Running on Talos's own server (deploy/, docs/self-hosting.md): files on the
 * server's encrypted disk, and the API behind a reverse proxy (Caddy).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyRequest } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig, trustProxyOption } from '../src/config.js';
import { createPool } from '../src/db.js';
import { logRequest } from '../src/logging.js';
import { RateLimiter } from '../src/login/routes.js';
import { API_URL } from './helpers.js';

const PROD = {
  NODE_ENV: 'production',
  DATABASE_URL: API_URL,
  AUTH_MODE: 'session',
  APP_URL: 'https://app.talosksa.com',
  MAIL_DRIVER: 'smtp',
  SMTP_URL: 'smtps://u:p@h:465',
};

describe('files on the server disk in production', () => {
  it('are allowed in one fixed absolute folder', () => {
    const config = loadConfig({ ...PROD, STORAGE_DRIVER: 'local', STORAGE_LOCAL_DIR: '/data/files' });
    expect(config.STORAGE_DRIVER).toBe('local');
    expect(config.STORAGE_LOCAL_DIR).toBe('/data/files');
  });

  it('are refused in a relative folder, which would depend on where the process starts', () => {
    expect(() => loadConfig({ ...PROD, STORAGE_DRIVER: 'local' })).toThrow(/absolute folder/);
    expect(() => loadConfig({ ...PROD, STORAGE_DRIVER: 'local', STORAGE_LOCAL_DIR: 'data/files' })).toThrow(/absolute folder/);
  });

  it('the bucket still works as before', () => {
    expect(() => loadConfig({ ...PROD, STORAGE_DRIVER: 'gcs', GCS_BUCKET: 'b' })).not.toThrow();
    expect(() => loadConfig({ ...PROD, STORAGE_DRIVER: 'gcs' })).toThrow(/GCS_BUCKET/);
  });
});

describe('TRUST_PROXY', () => {
  const base = { NODE_ENV: 'test', DATABASE_URL: API_URL };

  it('takes IP addresses and CIDR ranges only', () => {
    expect(trustProxyOption(loadConfig({ ...base, TRUST_PROXY: '172.30.10.10' }))).toEqual(['172.30.10.10']);
    expect(trustProxyOption(loadConfig({ ...base, TRUST_PROXY: '172.30.10.0/24, fd00::/8' }))).toEqual(['172.30.10.0/24', 'fd00::/8']);
  });

  it('refuses anything that would trust every sender', () => {
    for (const bad of ['true', '1', 'loopback', '10.0.0.0/33', '10.0.0.1/', '10.0.0.0/8/1', '::1/129', '172.30.10.10,']) {
      expect(() => loadConfig({ ...base, TRUST_PROXY: bad }), bad).toThrow(/TRUST_PROXY/);
    }
  });

  it('is off when not set: forwarded headers are never trusted', () => {
    expect(trustProxyOption(loadConfig(base))).toBe(false);
  });
});

describe('the visitor address behind the proxy', () => {
  class RecordingLimiter extends RateLimiter {
    keys: string[] = [];
    override allow(key: string) {
      this.keys.push(key);
      return true;
    }
  }
  let pool: pg.Pool;
  beforeAll(() => {
    pool = createPool(API_URL);
  });
  afterAll(async () => {
    await pool.end();
  });

  const appWith = (env: Record<string, string>, limiter: RateLimiter) => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: API_URL,
      STORAGE_LOCAL_DIR: mkdtempSync(path.join(tmpdir(), 'talos-proxy-')),
      ...env,
    });
    return buildApp(config, pool, { loginLimiter: limiter });
  };
  const loginFrom = (app: ReturnType<typeof appWith>, remoteAddress: string, forwarded?: string) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress,
      headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
      payload: { email: 'nobody@test.example', password: 'not-the-password' },
    });

  it('is the forwarded one when the request comes from the trusted proxy', async () => {
    const limiter = new RecordingLimiter(100, 60_000);
    const app = appWith({ TRUST_PROXY: '172.30.10.10' }, limiter);
    await loginFrom(app, '172.30.10.10', '203.0.113.7');
    await app.close();
    expect(limiter.keys).toEqual(['203.0.113.7:/api/auth/login']);
  });

  it('is never taken from the header of anyone else', async () => {
    const limiter = new RecordingLimiter(100, 60_000);
    const app = appWith({ TRUST_PROXY: '172.30.10.10' }, limiter);
    await loginFrom(app, '198.51.100.9', '203.0.113.7');
    await app.close();
    expect(limiter.keys).toEqual(['198.51.100.9:/api/auth/login']);
  });

  it('ignores forwarded headers when no proxy is set', async () => {
    const limiter = new RecordingLimiter(100, 60_000);
    const app = appWith({}, limiter);
    await loginFrom(app, '198.51.100.9', '203.0.113.7');
    await app.close();
    expect(limiter.keys).toEqual(['198.51.100.9:/api/auth/login']);
  });
});

describe('the request log', () => {
  it('never holds what comes after "?" in the address (reset and invitation tokens)', () => {
    const req = { method: 'GET', url: '/api/auth/reset?token=SECRET', host: 'app.talosksa.com', ip: '203.0.113.7' } as FastifyRequest;
    expect(logRequest(req)).toEqual({ method: 'GET', url: '/api/auth/reset', host: 'app.talosksa.com', remoteAddress: '203.0.113.7' });
    expect(JSON.stringify(logRequest(req))).not.toContain('SECRET');
  });
});
