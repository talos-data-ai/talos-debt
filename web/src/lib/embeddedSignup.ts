/**
 * Opens Meta's sign-up window (Embedded Signup) so a company connects its own
 * WhatsApp number to Talos. Meta answers twice: a message from facebook.com with
 * the ids of the WhatsApp account and number, and the login callback with a
 * one-time code. Both go to the API (POST /api/whatsapp/connect), which turns the
 * code into the company's token server to server. The code is useless without
 * Talos's app secret, and the browser never sees a token.
 *
 * Meta's script is loaded only here, only when an owner presses Connect, and only
 * when the API says the real Meta is on (setup.mode = meta). In development and
 * tests (mode = fake) nothing is loaded and made-up ids are returned.
 */
import type { WhatsAppConnection, WhatsAppSignup } from '../api/types';

export class SignupStopped extends Error {
  constructor(readonly reason: 'cancelled' | 'error' | 'blocked', message: string) {
    super(message);
  }
}

interface FbLoginResponse {
  authResponse?: { code?: string } | null;
  status?: string;
}
interface Fb {
  init(o: Record<string, unknown>): void;
  login(cb: (r: FbLoginResponse) => void, o: Record<string, unknown>): void;
}
declare global {
  interface Window {
    FB?: Fb;
    fbAsyncInit?: () => void;
  }
}

let sdk: Promise<Fb> | null = null;
function loadSdk(appId: string, version: string, lang: 'ar' | 'en'): Promise<Fb> {
  if (sdk) return sdk;
  sdk = new Promise<Fb>((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB!.init({ appId, autoLogAppEvents: true, xfbml: false, version });
      resolve(window.FB!);
    };
    const s = document.createElement('script');
    s.src = `https://connect.facebook.net/${lang === 'ar' ? 'ar_AR' : 'en_US'}/sdk.js`;
    s.async = true;
    s.defer = true;
    s.crossOrigin = 'anonymous';
    s.onerror = () => {
      sdk = null;
      reject(new SignupStopped('blocked', "Meta's sign-up window could not load. Check your connection or any blocker, then try again."));
    };
    document.head.appendChild(s);
  });
  return sdk;
}

function fromFacebook(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return new URL(origin).protocol === 'https:' && (host === 'facebook.com' || host.endsWith('.facebook.com'));
  } catch {
    return false;
  }
}

/** Opens Meta's window and waits for the company to finish it. */
export async function runEmbeddedSignup(
  setup: WhatsAppConnection['setup'],
  opts: { coexistence: boolean; lang: 'ar' | 'en' },
): Promise<WhatsAppSignup> {
  if (setup.mode === 'fake') {
    // Development: what Meta would return, with ids only the pretend Meta accepts.
    const n = String(Date.now()).slice(-9);
    return { code: `dev-${n}`, waba_id: 'FAKE_WABA_DEV', phone_number_id: `FAKE_PHONE_${n}`, coexistence: opts.coexistence };
  }
  if (setup.mode !== 'meta' || !setup.app_id || !setup.config_id) {
    throw new SignupStopped('error', 'Connecting a WhatsApp number is not turned on yet.');
  }
  const fb = await loadSdk(setup.app_id, setup.api_version, opts.lang);

  return new Promise<WhatsAppSignup>((resolve, reject) => {
    let ids: { waba_id: string; phone_number_id: string } | null = null;
    let code: string | null = null;
    let over = false;
    const finish = (err?: SignupStopped) => {
      if (over) return;
      if (err) {
        over = true;
        window.removeEventListener('message', onMessage);
        reject(err);
      } else if (ids && code) {
        over = true;
        window.removeEventListener('message', onMessage);
        resolve({ code, ...ids, coexistence: opts.coexistence });
      }
    };
    const onMessage = (event: MessageEvent) => {
      if (!fromFacebook(event.origin) || typeof event.data !== 'string') return;
      let data: { type?: string; event?: string; data?: Record<string, string> };
      try {
        data = JSON.parse(event.data) as typeof data;
      } catch {
        return;
      }
      if (data.type !== 'WA_EMBEDDED_SIGNUP') return;
      if (data.event?.startsWith('FINISH') && data.data?.waba_id && data.data.phone_number_id) {
        ids = { waba_id: data.data.waba_id, phone_number_id: data.data.phone_number_id };
        finish();
      } else if (data.event === 'CANCEL') {
        finish(new SignupStopped('cancelled', 'The sign-up was closed before it finished.'));
      } else if (data.event === 'ERROR') {
        finish(new SignupStopped('error', data.data?.error_message ?? 'Meta reported a problem. Please try again.'));
      }
    };
    window.addEventListener('message', onMessage);

    fb.login(
      (r) => {
        if (r.authResponse?.code) {
          code = r.authResponse.code;
          finish();
          // Meta's message with the ids can come a moment after the code.
          setTimeout(() => finish(ids ? undefined : new SignupStopped('error', 'Meta did not say which number was chosen. Please try again.')), 10_000);
        } else {
          finish(new SignupStopped('cancelled', 'The sign-up was closed before it finished.'));
        }
      },
      {
        config_id: setup.config_id,
        response_type: 'code',
        override_default_response_type: true,
        extras: {
          setup: {},
          sessionInfoVersion: '3',
          // A number the company keeps on the WhatsApp Business app (coexistence).
          ...(opts.coexistence ? { featureType: 'whatsapp_business_app_onboarding' } : {}),
        },
      },
    );
  });
}
