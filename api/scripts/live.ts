/**
 * Shared by the live tests on a developer's computer (whatsapp-live-test.ts and
 * connect-live-test.ts): a public address (Cloudflare quick tunnel) and Meta's
 * webhook pointed at it. Development only.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export type MetaAnswer = {
  ok: boolean;
  data: Record<string, unknown> & { error?: { message?: string; code?: number } };
};

/** One call to Meta's Graph API. Never throws: a network problem comes back as an error. */
export function graphCaller(apiVersion: string) {
  return async (path: string, init: RequestInit & { token: string }): Promise<MetaAnswer> => {
    const { token, ...rest } = init;
    const res = await fetch(`https://graph.facebook.com/${apiVersion}${path}`, {
      ...rest,
      headers: { authorization: `Bearer ${token}`, ...(rest.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    if (!res) return { ok: false, data: { error: { message: 'Meta could not be reached: check the internet connection' } } };
    return { ok: res.ok, data: (await res.json().catch(() => ({}))) as MetaAnswer['data'] };
  };
}

/** Opens a public https address to a local port. The address is null when the tunnel did not start. */
export async function openTunnel(port: number): Promise<{ url: string | null; process: ChildProcess }> {
  const child = spawn('npx', ['--yes', 'cloudflared@0.9.0', 'tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Wait for both the address and a live connection to Cloudflare.
  const url = await new Promise<string | null>((resolve) => {
    let found: string | null = null;
    let connected = false;
    const timer = setTimeout(() => resolve(connected ? found : null), 120_000);
    const done = (v: string | null) => {
      clearTimeout(timer);
      resolve(v);
    };
    const look = (chunk: Buffer) => {
      const text = chunk.toString();
      found ??= /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text)?.[0] ?? null;
      connected ||= /Registered tunnel connection/i.test(text);
      if (found && connected) done(found);
    };
    child.stdout?.on('data', look);
    child.stderr?.on('data', look);
    child.on('error', () => done(null));
    child.on('exit', () => done(null));
  });
  return { url, process: child };
}

/** Is the public address found from this computer? It can take a few minutes on Windows. */
export async function answersHere(publicUrl: string, tries: number, everyMs = 2_000): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const ok = await fetch(`${publicUrl}/health`, { signal: AbortSignal.timeout(5_000) })
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return false;
}

/**
 * Points the Meta app's WhatsApp webhook at the public address. Meta checks the
 * address at once, and a new one may need a little time, so this tries for about 2 minutes.
 */
export async function pointWebhook(
  meta: ReturnType<typeof graphCaller>,
  o: { appId: string; appSecret: string; verifyToken: string; callback: string; fields: string[]; say: (s: string) => void },
): Promise<MetaAnswer> {
  let answer: MetaAnswer = { ok: false, data: {} };
  for (let i = 0; i < 12; i++) {
    answer = await meta(`/${o.appId}/subscriptions`, {
      token: `${o.appId}|${o.appSecret}`,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        object: 'whatsapp_business_account',
        callback_url: o.callback,
        verify_token: o.verifyToken,
        fields: o.fields.join(','),
        include_values: 'true',
      }).toString(),
    });
    const why = answer.data.error?.message ?? '';
    if (answer.ok || !/callback|verif|url|reach|respon/i.test(why)) break;
    if (i === 0) o.say('   Meta cannot reach the new address yet; trying again every 10 seconds...');
    await new Promise((r) => setTimeout(r, 10_000));
  }
  return answer;
}
