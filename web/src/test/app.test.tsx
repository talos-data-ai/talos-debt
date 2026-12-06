/**
 * Screen tests: the whole app with the sample data source, in English and
 * Arabic. The end-to-end run (e2e/run.mjs) covers the same flows against the
 * real API and database.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { demoBilling, demoInvoices, demoSource } from '../api/demo';
import { ApiError, type DataSource } from '../api/source';
import type { Me } from '../api/types';
import { cleanAmount } from '../components/actions';
import { errorText } from '../components/ui';
import { translate } from '../i18n';
import { ar as arText } from '../i18n/ar';
import { en as enText } from '../i18n/en';
import { notificationLink, notificationText } from '../lib/notifications';
import type { Conversation } from '../api/types';
import { NEW_IN_PLAN } from '../lib/plans';
import { safeNext } from '../pages/Auth';
import { luhnOk } from '../pages/Billing';
import { guideStepOf } from '../pages/WhatsApp';
import { prefillSetup, saudiMobile } from '../lib/embeddedSignup';

const en = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate('en', k, v);
const ar = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate('ar', k, v);

function renderAt(path: string, source: DataSource = demoSource, lang: 'en' | 'ar' = 'en') {
  return render(<App source={source} initialPath={path} lang={lang} />);
}

/** The first debtor in the list, once the list has loaded. */
async function firstDebtorLink(): Promise<HTMLElement> {
  return waitFor(() => {
    const a = screen.getAllByRole('link').find((x) => /^\/debtors\/./.test(x.getAttribute('href') ?? ''));
    if (!a) throw new Error('list not loaded');
    return a;
  });
}

function withRole(role: Me['user']['role']): DataSource {
  return {
    ...demoSource,
    me: async () => ({ ...(await demoSource.me()), user: { id: 'u9', fullName: 'Vera Viewer', role } }),
  };
}

beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
});

// ------------------------------------------------------------ small rules

describe('typed amounts', () => {
  it('accepts grouped, Arabic-digit and two-decimal amounts, as text', () => {
    expect(cleanAmount('1,250.5')).toBe('1250.50');
    expect(cleanAmount('٣٠٠')).toBe('300.00');
    expect(cleanAmount(' 99.99 ')).toBe('99.99');
    expect(cleanAmount('0012')).toBe('12.00');
  });
  it('refuses zero, negatives, three decimals and words', () => {
    for (const bad of ['0', '0.00', '-5', '1.234', 'abc', '', '1e5']) expect(cleanAmount(bad)).toBeNull();
  });
});

describe('after login, only pages inside the app are followed', () => {
  it('keeps app paths and refuses other sites', () => {
    expect(safeNext('/debtors?status=paid')).toBe('/debtors?status=paid');
    expect(safeNext('//evil.example')).toBe('/');
    expect(safeNext('/\\evil.example')).toBe('/');
    expect(safeNext('https://evil.example')).toBe('/');
    expect(safeNext('/login?next=/x')).toBe('/');
    expect(safeNext(null)).toBe('/');
  });
});

describe('error messages', () => {
  it('uses our own words for known refusals, in both languages', () => {
    const t = ((k, v) => translate('ar', k, v)) as Parameters<typeof errorText>[1];
    expect(errorText(new ApiError(409, 'outside_working_hours', 'x'), t)).toBe(ar('error.outside_working_hours'));
    expect(errorText(new ApiError(502, 'failed', 'x'), t)).toBe(ar('error.send_failed'));
    expect(errorText(new ApiError(500, 'boom', 'stack trace'), t)).toBe(ar('common.failed'));
    expect(errorText(new Error('x'), t)).toBe(ar('common.failed'));
  });
  it('shows the API message for a field rule it names', () => {
    const t = ((k, v) => translate('en', k, v)) as Parameters<typeof errorText>[1];
    expect(errorText(new ApiError(400, 'invalid', 'The corrected amount must be at least SAR 500.00'), t)).toContain('SAR 500.00');
  });
});

describe('notification text', () => {
  const base = { id: 'n', kind: 'system' as const, title: 'Fallback title', target_table: null, target_id: null, read_at: null, created_at: new Date().toISOString() };
  it('is built from the details in the reader language', () => {
    const n = { ...base, kind: 'dispute' as const, data: { event: 'dispute' as const, name: 'Imran', ref: 'DBT-1', debtor_id: 'd1' } };
    expect(notificationText(n, (k, v) => translate('en', k, v))).toBe(en('note.dispute', { name: 'Imran', ref: 'DBT-1' }));
    expect(notificationText(n, (k, v) => translate('ar', k, v))).toBe(ar('note.dispute', { name: 'Imran', ref: 'DBT-1' }));
    expect(notificationLink(n)).toBe('/approvals');
  });
  it('builds the daily summary from its counts', () => {
    const n = { ...base, data: { event: 'summary' as const, summary: { reminders_sent: 12, replies: 3, promises: 2, payments_to_review: 1 } } };
    expect(notificationText(n, (k, v) => translate('en', k, v))).toBe(en('note.summary', { sent: 12, replies: 3, promises: 2, payments: 1 }));
  });
  it('falls back to the stored title without details', () => {
    expect(notificationText({ ...base, data: null }, (k, v) => translate('en', k, v))).toBe('Fallback title');
  });
  it('tells staff a held reply could not go out (1.11)', () => {
    const n = { ...base, kind: 'reply' as const, data: { event: 'held_expired' as const, name: 'Fahad', ref: 'DBT-2', debtor_id: 'f1' } };
    expect(notificationText(n, (k, v) => translate('ar', k, v))).toBe(ar('note.held_expired', { name: 'Fahad', ref: 'DBT-2' }));
    expect(notificationLink(n)).toBe('/debtors/f1');
  });
  it('tells staff about a receipt sent again, or any other file, in both languages (1.13)', () => {
    for (const event of ['receipt_again', 'file_sent'] as const) {
      const n = { ...base, kind: 'payment_to_review' as const, data: { event, name: 'Rahim', ref: 'DBT-3', debtor_id: 'r1' } };
      expect(notificationText(n, (k, v) => translate('en', k, v))).toBe(en(`note.${event}`, { name: 'Rahim', ref: 'DBT-3' }));
      expect(notificationText(n, (k, v) => translate('ar', k, v))).toBe(ar(`note.${event}`, { name: 'Rahim', ref: 'DBT-3' }));
      expect(notificationLink(n)).toBe('/debtors/r1');
    }
    // A receipt that became a payment leads to the approvals, with its amount.
    const paid = { ...base, kind: 'payment_to_review' as const, data: { event: 'receipt' as const, name: 'Rahim', ref: 'DBT-3', amount: '2100.00', debtor_id: 'r1' } };
    expect(notificationText(paid, (k, v) => translate('en', k, v))).toBe(en('note.payment_to_review', { name: 'Rahim', ref: 'DBT-3', amount: '2,100' }));
    expect(notificationLink(paid)).toBe('/approvals');
  });
  it('links to the debtor when it is about one', () => {
    expect(notificationLink({ ...base, data: { event: 'needs_reply', debtor_id: 'abc' } })).toBe('/debtors/abc');
  });
});

describe('every text exists in both languages', () => {
  it('has the same keys in English and Arabic, with no em dashes and no empty text', () => {
    expect(Object.keys(arText).sort()).toEqual(Object.keys(enText).sort());
    const all = JSON.stringify([enText, arText]);
    expect(all.includes('\u2014')).toBe(false);
    for (const v of [...Object.values(enText), ...Object.values(arText)]) {
      for (const s of typeof v === 'string' ? [v] : Object.values(v)) expect(s.trim()).not.toBe('');
    }
  });
  it('Arabic text uses the same placeholders as English', () => {
    const vars = (v: unknown) => [...new Set(JSON.stringify(v).match(/\{\w+\}/g) ?? [])].sort();
    for (const k of Object.keys(enText) as (keyof typeof enText)[]) {
      const e = vars(enText[k]).filter((x) => x !== '{count}');
      const a = vars(arText[k]).filter((x) => x !== '{count}');
      expect([k, a]).toEqual([k, e]);
    }
  });
});

// ------------------------------------------------------------------ login

describe('login', () => {
  it('sends a visitor without a session to the login page, then back to where they were', async () => {
    let signedIn = false;
    const source: DataSource = {
      ...demoSource,
      me: async () => {
        if (!signedIn) throw new ApiError(401, 'unauthorized', 'Log in');
        return demoSource.me();
      },
      login: async (email, password) => {
        if (password !== 'correct horse') throw new ApiError(401, 'wrong_login', 'x');
        signedIn = email === 'noura@alnokhba.example';
      },
    };
    const user = userEvent.setup();
    renderAt('/debtors?status=disputed', source);
    expect(await screen.findByRole('heading', { name: en('login.title') })).toBeInTheDocument();

    await user.type(screen.getByLabelText(en('login.email')), 'noura@alnokhba.example');
    await user.type(screen.getByLabelText(en('login.password')), 'wrong one');
    await user.click(screen.getByRole('button', { name: en('login.submit') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(en('login.wrong'));
    // The password is cleared after a failed try.
    expect(screen.getByLabelText(en('login.password'))).toHaveValue('');

    await user.type(screen.getByLabelText(en('login.password')), 'correct horse');
    await user.click(screen.getByRole('button', { name: en('login.submit') }));
    expect(await screen.findByRole('heading', { name: en('debtors.title') })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: new RegExp(en('status.disputed')) })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows the locked message in Arabic', async () => {
    const source: DataSource = {
      ...demoSource,
      me: async () => {
        throw new ApiError(401, 'unauthorized', 'x');
      },
      login: async () => {
        throw new ApiError(423, 'locked', 'Too many wrong passwords.');
      },
    };
    const user = userEvent.setup();
    renderAt('/', source, 'ar');
    await user.type(await screen.findByLabelText(ar('login.email')), 'a@b.co');
    await user.type(screen.getByLabelText(ar('login.password')), 'whatever-123');
    await user.click(screen.getByRole('button', { name: ar('login.submit') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(ar('error.locked'));
    expect(document.documentElement).toHaveAttribute('dir', 'rtl');
  });

  it('shows and hides the password', async () => {
    const user = userEvent.setup();
    renderAt('/login');
    const input = await screen.findByLabelText(en('login.password'));
    expect(input).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: en('login.showPassword') }));
    expect(input).toHaveAttribute('type', 'text');
  });

  it('forgot password always says the link is on its way', async () => {
    const sent: string[] = [];
    const user = userEvent.setup();
    renderAt('/forgot', { ...demoSource, forgotPassword: async (e) => void sent.push(e) });
    await user.type(await screen.findByLabelText(en('login.email')), 'nobody@example.com');
    await user.click(screen.getByRole('button', { name: en('forgot.submit') }));
    expect(await screen.findByText(en('forgot.sent', { email: 'nobody@example.com' }))).toBeInTheDocument();
    expect(sent).toEqual(['nobody@example.com']);
  });

  it('a new password must be long enough and typed the same twice', async () => {
    const saved: string[] = [];
    const user = userEvent.setup();
    renderAt('/reset?token=abc', { ...demoSource, resetPassword: async (_t, p) => void saved.push(p) });
    const pw = await screen.findByLabelText(en('reset.password'));
    await user.type(pw, 'short');
    await user.click(screen.getByRole('button', { name: en('reset.submit') }));
    expect(await screen.findByText(en('reset.tooShort'))).toBeInTheDocument();
    await user.type(pw, ' but now long');
    await user.type(screen.getByLabelText(en('reset.confirm')), 'something else');
    await user.click(screen.getByRole('button', { name: en('reset.submit') }));
    expect(await screen.findByText(en('reset.noMatch'))).toBeInTheDocument();
    expect(saved).toEqual([]);
    await user.clear(screen.getByLabelText(en('reset.confirm')));
    await user.type(screen.getByLabelText(en('reset.confirm')), 'short but now long');
    await user.click(screen.getByRole('button', { name: en('reset.submit') }));
    expect(await screen.findByText(en('reset.done'))).toBeInTheDocument();
    expect(saved).toEqual(['short but now long']);
  });

  it('an expired link offers a new one', async () => {
    renderAt('/reset?token=old', {
      ...demoSource,
      checkResetLink: async () => {
        throw new ApiError(410, 'link_expired', 'x');
      },
    });
    expect(await screen.findByText(en('reset.expired'))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: en('reset.newLink') })).toHaveAttribute('href', '/forgot');
  });

  it('an invitation greets the person by name', async () => {
    renderAt('/reset?token=inv', { ...demoSource, checkResetLink: async () => ({ kind: 'invite', fullName: 'Sara Al-Harbi', email: 'sara@x.example' }) });
    expect(await screen.findByRole('heading', { name: en('reset.inviteTitle', { name: 'Sara' }) })).toBeInTheDocument();
  });
});

// ------------------------------------------------------------------ pages

describe('pages and actions', () => {
  it('records a payment and confirms it', async () => {
    const calls: unknown[] = [];
    const source: DataSource = { ...demoSource, recordPayment: async (id, input) => void calls.push([id, input]) };
    const user = userEvent.setup();
    renderAt('/debtors', source);
    const first = await firstDebtorLink();
    await user.click(first);
    await user.click(await screen.findByRole('button', { name: en('debtor.recordPayment') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: en('action.payment.submit') }));
    expect(within(dialog).getByText(en('common.required'))).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(en('action.payment.amount')), '1,000.5');
    await user.click(within(dialog).getByLabelText(en('method.cash')));
    await user.click(within(dialog).getByRole('button', { name: en('action.payment.submit') }));
    expect(await screen.findByText(en('action.payment.done', { amount: '1,000.50' }))).toBeInTheDocument();
    expect(calls).toHaveLength(1);
    expect((calls[0] as [string, { amount: string; method: string }])[1]).toMatchObject({ amount: '1000.50', method: 'cash' });
  });

  it('refuses a payment larger than what is owed, without calling the API', async () => {
    const calls: unknown[] = [];
    const user = userEvent.setup();
    renderAt('/debtors', { ...demoSource, recordPayment: async (...a) => void calls.push(a) });
    const first = await firstDebtorLink();
    await user.click(first);
    await user.click(await screen.findByRole('button', { name: en('debtor.recordPayment') }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(en('action.payment.amount')), '99999999');
    await user.click(within(dialog).getByRole('button', { name: en('action.payment.submit') }));
    expect(within(dialog).getByLabelText(en('action.payment.amount'))).toHaveAttribute('aria-invalid', 'true');
    expect(calls).toHaveLength(0);
  });

  it('shows the receipt a debtor sent in the conversation, in both languages (1.13)', async () => {
    for (const lang of ['en', 'ar'] as const) {
      const t = lang === 'en' ? en : ar;
      const { unmount } = renderAt('/debtors?status=paid', { ...demoSource, documentUrl: (id) => `/files/${id}` }, lang);
      await userEvent.setup().click(await firstDebtorLink());
      const link = await screen.findByRole('link', { name: t('event.file') });
      expect(link.getAttribute('href')).toMatch(/^\/files\/8{8}-/);
      expect(link).toHaveAttribute('target', '_blank');
      unmount();
    }
  });

  it('staff reply by hand, which takes the conversation over, and can hand it back (1.15)', async () => {
    const replies: [string, string][] = [];
    const switches: boolean[] = [];
    let assistant = true;
    const conv = (): Conversation => ({
      assistant, taken_over_at: assistant ? null : new Date().toISOString(), taken_over_by: assistant ? null : 'Noura Al-Qahtani',
      phone_id: 'p1', window_closes_at: new Date(Date.now() + 5 * 3_600_000).toISOString(), within_working_hours: true,
      working_hours: { start: '09:00', end: '20:00', days: [0, 1, 2, 3, 4], timezone: 'Asia/Riyadh' }, held: null, blocked: null,
    });
    const source: DataSource = {
      ...demoSource,
      conversation: async () => conv(),
      replyToDebtor: async (id, text) => {
        replies.push([id, text]);
        assistant = false;
      },
      setAssistant: async (_id, on) => {
        switches.push(on);
        assistant = on;
        return conv();
      },
    };
    const user = userEvent.setup();
    renderAt('/debtors', source);
    await user.click(await firstDebtorLink());
    expect(await screen.findByRole('heading', { name: en('reply.assistantOn') })).toBeInTheDocument();
    // An empty reply is not sent.
    await user.click(screen.getByRole('button', { name: en('reply.send') }));
    expect(await screen.findByText(en('common.required'))).toBeInTheDocument();
    expect(replies).toHaveLength(0);
    await user.type(screen.getByLabelText(en('reply.label')), 'Hello, how can I help?');
    await user.click(screen.getByRole('button', { name: en('reply.send') }));
    expect(await screen.findByText(en('reply.sent'))).toBeInTheDocument();
    expect(replies[0]?.[1]).toBe('Hello, how can I help?');
    expect(await screen.findByRole('heading', { name: en('reply.staffOn', { name: 'Noura Al-Qahtani' }) })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en('reply.handBack') }));
    expect(await screen.findByRole('heading', { name: en('reply.assistantOn') })).toBeInTheDocument();
    expect(switches).toEqual([true]);
  });

  it('after 24 hours only a reminder is offered, and a refused reply is explained, in Arabic too (1.15)', async () => {
    const closed: DataSource = {
      ...demoSource,
      conversation: async () => ({
        assistant: true, taken_over_at: null, taken_over_by: null, phone_id: null, window_closes_at: null, within_working_hours: true,
        working_hours: { start: '09:00', end: '20:00', days: [0, 1, 2, 3, 4], timezone: 'Asia/Riyadh' }, held: null, blocked: 'window_closed',
      }),
    };
    const user = userEvent.setup();
    const first = renderAt('/debtors?status=in_follow_up', closed, 'ar');
    await user.click(await firstDebtorLink());
    expect(await screen.findByText(ar('reply.windowClosed'))).toBeInTheDocument();
    expect(screen.queryByLabelText(ar('reply.label'))).toBeNull();
    await user.click(screen.getByRole('button', { name: ar('reply.sendReminder') }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    first.unmount();

    const refusing: DataSource = {
      ...demoSource,
      conversation: async () => ({
        assistant: true, taken_over_at: null, taken_over_by: null, phone_id: 'p1', window_closes_at: new Date(Date.now() + 3_600_000).toISOString(),
        within_working_hours: true, working_hours: { start: '09:00', end: '20:00', days: [0, 1, 2, 3, 4], timezone: 'Asia/Riyadh' }, held: null, blocked: null,
      }),
      replyToDebtor: async () => {
        throw new ApiError(400, 'wording_not_allowed', 'x');
      },
    };
    renderAt('/debtors?status=in_follow_up', refusing, 'ar');
    await user.click(await firstDebtorLink());
    const box = await screen.findByLabelText(ar('reply.label'));
    await user.type(box, 'سنرفع دعوى');
    await user.click(screen.getByRole('button', { name: ar('reply.send') }));
    expect(await screen.findByText(ar('error.wording_not_allowed'))).toBeInTheDocument();
  });

  it('a reply held outside working hours can be sent edited or dropped, in both languages (1.11)', async () => {
    for (const lang of ['en', 'ar'] as const) {
      const t = lang === 'en' ? en : ar;
      const sent: [string, string | undefined][] = [];
      const dropped: string[] = [];
      let held: Conversation['held'] = { id: 'h1', body: 'Thank you. SAR 2100.00 is still owed.', created_at: new Date().toISOString(), ai_generated: true };
      const source: DataSource = {
        ...demoSource,
        conversation: async () => ({
          assistant: true, taken_over_at: null, taken_over_by: null, phone_id: 'p1', window_closes_at: new Date(Date.now() + 3_600_000).toISOString(),
          within_working_hours: true, working_hours: { start: '09:00', end: '20:00', days: [0, 1, 2, 3, 4], timezone: 'Asia/Riyadh' }, held, blocked: null,
        }),
        sendHeldReply: async (id, text) => {
          sent.push([id, text]);
          held = null;
        },
        dropHeldReply: async (id) => void dropped.push(id),
      };
      const user = userEvent.setup();
      const view = renderAt('/debtors', source, lang);
      await user.click(await firstDebtorLink());
      const box = await screen.findByLabelText(t('held.label'));
      expect(box).toHaveValue('Thank you. SAR 2100.00 is still owed.');
      expect(screen.getByText(t('held.canSendNow'))).toBeInTheDocument();
      await user.clear(box);
      await user.type(box, 'Good morning, the team will call you today.');
      await user.click(screen.getByRole('button', { name: t('held.sendEdited') }));
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(await screen.findByText(t('held.sent'))).toBeInTheDocument();
      expect(sent).toEqual([['h1', 'Good morning, the team will call you today.']]);
      await waitFor(() => expect(screen.queryByLabelText(t('held.label'))).toBeNull());
      view.unmount();
    }
  });

  it('outside working hours a held reply says when it goes out, and can be dropped (1.11)', async () => {
    const dropped: string[] = [];
    const source: DataSource = {
      ...demoSource,
      conversation: async () => ({
        assistant: true, taken_over_at: null, taken_over_by: null, phone_id: 'p1', window_closes_at: new Date(Date.now() + 3_600_000).toISOString(),
        within_working_hours: false, working_hours: { start: '09:00', end: '20:00', days: [0, 1, 2, 3, 4], timezone: 'Asia/Riyadh' },
        held: { id: 'h2', body: 'Thank you.', created_at: new Date().toISOString(), ai_generated: true }, blocked: 'outside_working_hours',
      }),
      dropHeldReply: async (id) => void dropped.push(id),
    };
    const user = userEvent.setup();
    renderAt('/debtors', source);
    await user.click(await firstDebtorLink());
    expect(await screen.findByText(en('held.goesOut', { start: '09:00' }))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en('held.send') })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: en('held.drop') }));
    expect(await screen.findByText(en('held.dropped'))).toBeInTheDocument();
    expect(dropped).toEqual(['h2']);
  });

  it('viewers see who answers but cannot reply or take over (1.15)', async () => {
    renderAt('/debtors', withRole('viewer'));
    await userEvent.setup().click(await firstDebtorLink());
    expect(await screen.findByRole('heading', { name: en('reply.assistantOn') })).toBeInTheDocument();
    expect(screen.queryByLabelText(en('reply.label'))).toBeNull();
    expect(screen.queryByRole('button', { name: en('reply.takeOver') })).toBeNull();
  });

  it('pausing needs a reason', async () => {
    const calls: unknown[] = [];
    const user = userEvent.setup();
    renderAt('/debtors?status=in_follow_up', { ...demoSource, pauseDebt: async (...a) => void calls.push(a) });
    const first = await firstDebtorLink();
    await user.click(first);
    await user.click(await screen.findByRole('button', { name: en('debtor.pause') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: en('action.pause.submit') }));
    expect(calls).toHaveLength(0);
    await user.type(within(dialog).getByLabelText(en('action.pause.reason')), 'Agreed a salary deduction');
    await user.click(within(dialog).getByRole('button', { name: en('action.pause.submit') }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect((calls[0] as unknown[])[1]).toBe('Agreed a salary deduction');
  });

  it('shows a refused reminder in the reader language', async () => {
    const user = userEvent.setup();
    renderAt(
      '/debtors?status=in_follow_up',
      {
        ...demoSource,
        sendReminder: async () => {
          throw new ApiError(409, 'outside_working_hours', 'Outside working hours');
        },
      },
      'ar',
    );
    const first = await firstDebtorLink();
    await user.click(first);
    await user.click(await screen.findByRole('button', { name: ar('debtor.sendReminder') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: ar('debtor.sendReminder') }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(ar('error.outside_working_hours'));
  });

  it('rejecting a payment needs a reason', async () => {
    const calls: unknown[] = [];
    const user = userEvent.setup();
    renderAt('/approvals/payments', { ...demoSource, rejectPayment: async (...a) => void calls.push(a) });
    await user.click((await screen.findAllByRole('button', { name: en('approvals.reject') }))[0]!);
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(en('approvals.reject.reason')), 'No');
    await user.click(within(dialog).getByRole('button', { name: en('approvals.reject.submit') }));
    expect(calls).toHaveLength(0);
    await user.type(within(dialog).getByLabelText(en('approvals.reject.reason')), 't our bank');
    await user.click(within(dialog).getByRole('button', { name: en('approvals.reject.submit') }));
    await waitFor(() => expect(calls).toHaveLength(1));
  });

  it('deciding the debtor is right asks what happens to the debt', async () => {
    const calls: unknown[] = [];
    const user = userEvent.setup();
    renderAt('/approvals/disputes', { ...demoSource, resolveDispute: async (...a) => (calls.push(a), { debt_status: 'in_follow_up' }) });
    await user.click((await screen.findAllByRole('button', { name: en('approvals.dispute.resolveValid') }))[0]!);
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(en('approvals.dispute.note')), 'Checked the contract: rent was 1,200');
    await user.type(within(dialog).getByLabelText(en('approvals.dispute.correctAmount')), '1200');
    await user.click(within(dialog).getByRole('button', { name: en('approvals.dispute.submit') }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect((calls[0] as unknown[])[1]).toEqual({
      outcome: 'debtor_right',
      note: 'Checked the contract: rent was 1,200',
      action: 'correct_amount',
      corrected_amount: '1200.00',
    });
  });

  it('a viewer sees the numbers but no buttons that change anything', async () => {
    renderAt('/debtors', withRole('viewer'));
    expect(await screen.findByRole('heading', { name: en('debtors.title') })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en('debtors.add') })).not.toBeInTheDocument();
  });

  it('a viewer cannot approve payments', async () => {
    renderAt('/approvals/payments', withRole('viewer'));
    await screen.findAllByText(en('approvals.payment.read'));
    expect(screen.queryByRole('button', { name: en('approvals.approve') })).not.toBeInTheDocument();
  });

  it('settings: only owners and admins change the rules; hours must end after they start', async () => {
    const saved: unknown[] = [];
    const user = userEvent.setup();
    renderAt('/settings', { ...withRole('admin'), updateRules: async (c) => (saved.push(c), { ...(await demoSource.rules()), ...c }) });
    const from = await screen.findByLabelText(en('settings.rules.from'));
    const to = screen.getByLabelText(en('settings.rules.to'));
    await user.clear(to);
    await user.type(to, '08:00');
    await user.clear(from);
    await user.type(from, '10:00');
    await user.click(screen.getByRole('button', { name: en('common.save') }));
    expect(await screen.findByText(en('settings.rules.hoursOrder'))).toBeInTheDocument();
    expect(saved).toHaveLength(0);
    await user.clear(to);
    await user.type(to, '18:00');
    await user.click(screen.getByRole('switch'));
    await user.click(screen.getByRole('button', { name: en('common.save') }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ working_hours_start: '10:00', working_hours_end: '18:00', auto_send: true });
  });

  it('settings: staff see the rules but cannot change them', async () => {
    renderAt('/settings', withRole('staff'));
    expect(await screen.findByText(en('settings.rules.readOnly'))).toBeInTheDocument();
    expect(screen.getByLabelText(en('settings.rules.interval'))).toBeDisabled();
    expect(screen.queryByRole('button', { name: en('common.save') })).not.toBeInTheDocument();
  });

  it('team: an admin cannot make someone an owner or change an owner', async () => {
    renderAt('/settings/team', withRole('admin'));
    const owner = (await screen.findByText('Khalid Al-Ghamdi')).closest('li')!;
    expect(within(owner).queryByRole('combobox')).not.toBeInTheDocument();
    const staff = screen.getByText('Reem Al-Shehri').closest('li')!;
    const options = within(within(staff).getByRole('combobox')).getAllByRole('option').map((o) => o.textContent);
    expect(options).not.toContain(en('role.owner'));
  });

  it('add debtor: checks the form, then opens the new debtor', async () => {
    const sent: unknown[] = [];
    const user = userEvent.setup();
    renderAt('/debtors', { ...demoSource, addDebtor: async (d) => (sent.push(d), demoSource.addDebtor(d)) });
    await user.click(await screen.findByRole('button', { name: en('debtors.add') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: en('add.submit') }));
    expect(within(dialog).getAllByText(en('common.required')).length).toBeGreaterThanOrEqual(4);
    expect(sent).toHaveLength(0);
    await user.type(within(dialog).getByLabelText(en('add.fullName')), 'Test Person');
    await user.type(within(dialog).getByLabelText(en('add.idNumber')), '2123456789');
    await user.type(within(dialog).getByLabelText(en('add.phones')), '0551234567');
    await user.type(within(dialog).getByLabelText(en('add.amount')), '750');
    await user.type(within(dialog).getByLabelText(en('add.reason')), 'Uniform not returned');
    await user.click(within(dialog).getByRole('button', { name: en('add.submit') }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ full_name: 'Test Person', phones: ['0551234567'], debts: [{ amount: '750.00', reason: 'Uniform not returned' }] });
    expect(await screen.findByRole('heading', { level: 1, name: 'Test Person' })).toBeInTheDocument();
  });

  it('add debtor: shows the API field errors next to the right input', async () => {
    const user = userEvent.setup();
    renderAt('/debtors', {
      ...demoSource,
      addDebtor: async () => {
        throw new ApiError(400, 'invalid', 'x', [{ field: 'phones[0]', message: 'Phone "05" is too short' }]);
      },
    });
    await user.click(await screen.findByRole('button', { name: en('debtors.add') }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(en('add.fullName')), 'Test Person');
    await user.type(within(dialog).getByLabelText(en('add.idNumber')), '2123456789');
    await user.type(within(dialog).getByLabelText(en('add.phones')), '05');
    await user.type(within(dialog).getByLabelText(en('add.amount')), '750');
    await user.type(within(dialog).getByLabelText(en('add.reason')), 'Uniform');
    await user.click(within(dialog).getByRole('button', { name: en('add.submit') }));
    expect(await within(dialog).findByText('Phone "05" is too short')).toBeInTheDocument();
    expect(within(dialog).getByLabelText(en('add.phones'))).toHaveAttribute('aria-invalid', 'true');
  });

  it('import: refuses a file that is not Excel, and shows the check report', async () => {
    const user = userEvent.setup({ applyAccept: false });
    renderAt('/import', withRole('staff'));
    const input = (await screen.findByText(en('import.choose'))).closest('label')!.querySelector('input')!;
    await user.upload(input, new File(['a,b'], 'list.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(en('import.wrongType'));
    await user.upload(input, new File(['x'], 'debts with errors.xlsx'));
    expect(await screen.findByText(en('import.failed', { count: 3 }))).toBeInTheDocument();
    expect(screen.getByText(en('import.row', { row: 9 }))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Import \d/ })).not.toBeInTheDocument();
    await user.upload(input, new File(['x'], 'march.xlsx'));
    const confirm = await screen.findByRole('button', { name: en('import.confirm', { count: 24 }) });
    await user.click(confirm);
    expect(await screen.findByRole('heading', { name: en('import.done', { count: 24 }) })).toBeInTheDocument();
  });

  it('notifications: marks all as read', async () => {
    const user = userEvent.setup();
    renderAt('/notifications');
    const button = await screen.findByRole('button', { name: en('notes.markAll') });
    await user.click(button);
    await waitFor(() => expect(screen.getByText(en('notes.unread', { count: 0 }))).toBeInTheDocument());
  });

  it('the Arabic menu, pages and numbers', async () => {
    renderAt('/', demoSource, 'ar');
    expect(await screen.findByRole('link', { name: ar('nav.legal') })).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute('lang', 'ar');
    // Western digits in Arabic, as agreed.
    await waitFor(() => expect(document.body.textContent).toMatch(/\d/));
    expect(document.body.textContent).not.toMatch(/[٠-٩]/);
  });

  it('dialogs close with Escape and the cancel button', async () => {
    const user = userEvent.setup();
    renderAt('/debtors');
    await user.click(await screen.findByRole('button', { name: en('debtors.add') }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en('common.cancel') }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: en('add.title') })).not.toBeInTheDocument());
  });

  it('logging out goes to the login page', async () => {
    let out = false;
    const user = userEvent.setup();
    renderAt('/', { ...demoSource, logout: async () => void (out = true) });
    await user.click(await screen.findByRole('button', { name: en('nav.logout') }));
    expect(await screen.findByRole('heading', { name: en('login.title') })).toBeInTheDocument();
    expect(out).toBe(true);
  });
});

describe('documents', () => {
  it('lists the debtor documents and uploads a new one; other file types are refused', async () => {
    const sent: unknown[] = [];
    const user = userEvent.setup({ applyAccept: false });
    renderAt('/debtors', { ...demoSource, uploadDocument: async (a) => (sent.push(a), demoSource.uploadDocument(a)) });
    await user.click(await firstDebtorLink());
    expect(await screen.findByText('id-copy.jpg', { exact: false })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en('docs.add') }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText(en('docs.file'));
    await user.upload(input, new File(['x'], 'notes.txt', { type: 'text/plain' }));
    await user.click(within(dialog).getByRole('button', { name: en('docs.submit') }));
    expect(await within(dialog).findByText(en('docs.wrongType'))).toBeInTheDocument();
    expect(sent).toHaveLength(0);
    await user.upload(input, new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' }));
    await user.selectOptions(within(dialog).getByLabelText(en('docs.type')), 'contract');
    await user.click(within(dialog).getByRole('button', { name: en('docs.submit') }));
    expect(await screen.findByText(en('docs.done', { file: 'contract.pdf' }))).toBeInTheDocument();
    expect(sent[0]).toMatchObject({ docType: 'contract' });
  });
});

// ------------------------------------------------------- legal and Najiz

/** The case page of a sample legal debt, by debtor name. */
async function legalCaseOf(name: string) {
  const rows = await demoSource.legal();
  return rows.find((r) => r.full_name === name)!;
}

describe('legal and Najiz filing', () => {
  it('lists each debt with where it stands, the total as text, and the note template', async () => {
    renderAt('/legal');
    expect(await screen.findByText('Bilal Ahmed')).toBeInTheDocument();
    expect(screen.getByText(en('legal.stage.missing', { count: 2 }))).toBeInTheDocument();
    expect(screen.getByText(en('legal.stage.to_approve'))).toBeInTheDocument();
    expect(screen.getByText(en('legal.stage.approved'))).toBeInTheDocument();
    expect(screen.getByText(en('legal.total', { count: 3 }))).toBeInTheDocument();
    // 4,200 + 3,200 + 2,250, added as text
    expect(screen.getByText('9,650')).toBeInTheDocument();
    const tpl = screen.getByRole('link', { name: en('legal.template.download') });
    expect(tpl).toHaveAttribute('download', 'promissory-note-template.docx');
    expect(tpl.getAttribute('href')).toBeTruthy();
    // Only the approved debt can be chosen, and it is chosen at the start.
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByRole('button', { name: en('legal.fileSelected', { count: 1 }) })).toBeEnabled();
    expect(screen.queryByText('Omar Farouk')).not.toBeInTheDocument();
  });

  it('shows what was filed on Najiz, in Arabic', async () => {
    renderAt('/legal/filed', demoSource, 'ar');
    expect(await screen.findByText('Omar Farouk')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: ar('legal.title') })).toBeInTheDocument();
    expect(screen.getByText('401014800012345')).toBeInTheDocument();
    expect(screen.getByText('قيد التنفيذ')).toBeInTheDocument();
    expect(screen.getByText(ar('legal.checksHint'))).toBeInTheDocument();
  });

  it('a case with missing details cannot be approved until they are filled in', async () => {
    const bilal = await legalCaseOf('Bilal Ahmed');
    const saved: unknown[] = [];
    const user = userEvent.setup();
    renderAt(`/legal/case/${bilal.debt_id}`, { ...demoSource, saveNajizDetails: async (id, input) => void saved.push({ id, input }) });
    expect(await screen.findByText(en('case.missingTitle', { count: 2 }))).toBeInTheDocument();
    expect(screen.getByText(en('najiz.field.debtor_name'))).toBeInTheDocument();
    expect(screen.getByText(en('najiz.field.note_place'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en('case.approve') })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: en('case.editName') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    expect(within(dialog).getAllByText(en('common.required'))).toHaveLength(2);
    expect(saved).toHaveLength(0);
    await user.type(within(dialog).getByLabelText(en('case.firstName')), 'Bilal');
    await user.type(within(dialog).getByLabelText(en('case.familyName')), 'Ahmed');
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ id: bilal.debt_id, input: { debtor: { first_name: 'Bilal', family_name: 'Ahmed' } } });
  });

  it('the place of the note and its due type are asked for together', async () => {
    const bilal = await legalCaseOf('Bilal Ahmed');
    const saved: unknown[] = [];
    const user = userEvent.setup();
    renderAt(`/legal/case/${bilal.debt_id}`, { ...demoSource, saveNajizDetails: async (_id, input) => void saved.push(input) });
    await user.click(await screen.findByRole('button', { name: en('case.editNote') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText(en('case.onDemand')));
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    expect(within(dialog).getByText(en('common.required'))).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(en('case.placeLabel')), 'Jeddah');
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    await waitFor(() => expect(saved).toEqual([{ note: { issue_city: 'Jeddah', due_on_demand: true, due_date: null } }]));
  });

  it('approving needs the pledge and the owner email and mobile', async () => {
    const javed = await legalCaseOf('Javed Iqbal');
    const sent: unknown[] = [];
    const user = userEvent.setup();
    renderAt(`/legal/case/${javed.debt_id}`, { ...demoSource, approveFiling: async (id, input) => void sent.push({ id, input }) });
    expect(await screen.findByText(en('case.completeTitle'))).toBeInTheDocument();
    const email = screen.getByLabelText(en('case.contactEmail'));
    expect(email).toHaveValue('khalid@alnokhba.example');
    await user.click(screen.getByRole('button', { name: en('case.approve') }));
    expect(screen.getByText(en('case.pledgeNeeded'))).toBeInTheDocument();
    await user.clear(email);
    await user.type(email, 'not-an-email');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: en('case.approve') }));
    expect(screen.getByText(en('case.emailBad'))).toBeInTheDocument();
    expect(sent).toHaveLength(0);
    await user.clear(email);
    await user.type(email, 'owner@company.example');
    await user.click(screen.getByRole('button', { name: en('case.approve') }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ id: javed.debt_id, input: { contact_email: 'owner@company.example', contact_phone: '+966500000100', pledge: true } });
  });

  it('a viewer sees the case but cannot approve, edit or file', async () => {
    const javed = await legalCaseOf('Javed Iqbal');
    renderAt(`/legal/case/${javed.debt_id}`, withRole('viewer'));
    expect(await screen.findByText(en('case.viewerNote'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en('case.approve') })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en('case.editName') })).not.toBeInTheDocument();
  });

  it('filing signs in with Nafath: the number is shown, and the owner is asked to choose it', async () => {
    const started: string[][] = [];
    const run = {
      id: 'run-t', kind: 'file' as const, stage: 'waiting_nafath' as const, nafath_number: '47', nafath_expires_at: new Date(Date.now() + 60_000).toISOString(),
      nafath_sent: false, owner_phone_last4: '0100', started_at: new Date().toISOString(), stop_reason: null,
      cases: [{ debt_id: 'x', full_name: 'Nasir Mahmood', ref_code: 'DBT-2026-0019', amount: '2250.00', step: 'waiting' as const, request_number: null }],
    };
    const user = userEvent.setup();
    renderAt('/legal', { ...demoSource, startNajizRun: async (ids) => (started.push(ids), run), najizRun: async () => run, cancelNajizRun: async () => undefined });
    await user.click(await screen.findByRole('button', { name: en('legal.fileSelected', { count: 1 }) }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Nasir Mahmood')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: en('najiz.start') }));
    expect(await within(dialog).findByLabelText(en('najiz.nafathNumber', { n: '47' }))).toBeInTheDocument();
    // Not sent on WhatsApp until Meta approves a template: the screen does not claim it was.
    expect(within(dialog).getByText(en('najiz.nafathTell'))).toBeInTheDocument();
    expect(within(dialog).queryByText(en('najiz.nafathSent', { last4: '0100' }))).not.toBeInTheDocument();
    expect(started).toHaveLength(1);
    expect(started[0]).toHaveLength(1);
  });

  it('a filing that stopped says why, in Arabic', async () => {
    const run = {
      id: 'run-s', kind: 'file' as const, stage: 'stopped' as const, nafath_number: null, nafath_expires_at: null, nafath_sent: false, owner_phone_last4: '0100',
      started_at: new Date().toISOString(), stop_reason: 'captcha' as const,
      cases: [{ debt_id: 'x', full_name: 'Nasir Mahmood', ref_code: 'DBT-2026-0019', amount: '2250.00', step: 'stopped' as const, request_number: null }],
    };
    const user = userEvent.setup();
    renderAt('/legal', { ...demoSource, startNajizRun: async () => run, najizRun: async () => run }, 'ar');
    await user.click(await screen.findByRole('button', { name: ar('legal.fileSelected', { count: 1 }) }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: ar('najiz.start') }));
    expect(await screen.findByText(ar('najiz.stop.captcha'))).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: ar('najiz.stoppedTitle') })).toBeInTheDocument();
  });

  it('company details: owners and admins check the owner ID and unified number', async () => {
    const javed = await legalCaseOf('Javed Iqbal');
    const saved: unknown[] = [];
    const user = userEvent.setup();
    renderAt(`/legal/case/${javed.debt_id}`, { ...withRole('admin'), saveNajizDetails: async (_id, input) => void saved.push(input) });
    await user.click(await screen.findByRole('button', { name: en('case.editCompany') }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(en('case.ownerId')), '2000000100');
    await user.clear(within(dialog).getByLabelText(en('case.unified')));
    await user.type(within(dialog).getByLabelText(en('case.unified')), '4030000000');
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    expect(within(dialog).getByText(en('case.ownerIdBad'))).toBeInTheDocument();
    expect(within(dialog).getByText(en('case.unifiedBad'))).toBeInTheDocument();
    expect(saved).toHaveLength(0);
    await user.selectOptions(within(dialog).getByLabelText(en('case.ownerIdType')), 'iqama');
    await user.clear(within(dialog).getByLabelText(en('case.unified')));
    await user.type(within(dialog).getByLabelText(en('case.unified')), '7000000002');
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    await waitFor(() => expect(saved).toEqual([{ company: { owner_id_type: 'iqama', owner_id_number: '2000000100', unified_number: '7000000002' } }]));
  });

  it('staff do not see the company details button', async () => {
    const javed = await legalCaseOf('Javed Iqbal');
    renderAt(`/legal/case/${javed.debt_id}`);
    expect(await screen.findByText(en('case.completeTitle'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en('case.editCompany') })).not.toBeInTheDocument();
  });

  it('a missing file is uploaded from the case page, as a PDF only', async () => {
    const bilal = await legalCaseOf('Bilal Ahmed');
    const sent: unknown[] = [];
    const base = await demoSource.legalCase(bilal.debt_id);
    const user = userEvent.setup({ applyAccept: false });
    renderAt(`/legal/case/${bilal.debt_id}`, {
      ...demoSource,
      legalCase: async () => ({ ...base, files: { ...base.files, cr: null }, row: { ...base.row, missing: ['cr_file', ...base.row.missing] } }),
      uploadLegalFile: async (debtId, kind, file) => void sent.push({ debtId, kind, name: file.name }),
    });
    const input = await screen.findByLabelText(en('case.uploadOf', { file: en('case.file.cr') }));
    await user.upload(input, new File(['x'], 'cr.png', { type: 'image/png' }));
    expect(await screen.findByText(en('case.pdfOnly'))).toBeInTheDocument();
    expect(sent).toHaveLength(0);
    await user.upload(input, new File(['%PDF-1.4'], 'cr.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(sent).toEqual([{ debtId: bilal.debt_id, kind: 'cr', name: 'cr.pdf' }]));
  });

  it('a note that may already be on Najiz: staff confirm they checked Najiz before filing again', async () => {
    const calls: { ids: string[]; checked?: boolean }[] = [];
    const user = userEvent.setup();
    renderAt('/legal', {
      ...demoSource,
      startNajizRun: async (ids, opts) => {
        calls.push({ ids, checked: opts?.checkedNotOnNajiz });
        if (!opts?.checkedNotOnNajiz) throw new ApiError(409, 'najiz_check_first', 'A note may already be on Najiz.');
        throw new ApiError(409, 'najiz_busy', 'Busy');
      },
    }, 'ar');
    await user.click(await screen.findByRole('button', { name: ar('legal.fileSelected', { count: 1 }) }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: ar('najiz.start') }));
    expect(await within(dialog).findByText(ar('error.najiz_check_first'))).toBeInTheDocument();
    const start = within(dialog).getByRole('button', { name: ar('najiz.start') });
    expect(start).toBeDisabled();
    await user.click(within(dialog).getByLabelText(ar('najiz.checkedNotThere')));
    await user.click(start);
    expect(await within(dialog).findByText(ar('error.najiz_busy'))).toBeInTheDocument();
    expect(calls.map((c) => c.checked)).toEqual([false, true]);
  });

  it('status check: one Nafath approval, then each request with what its status means, in Arabic', async () => {
    let calls = 0;
    const filed = (await demoSource.legal()).filter((r) => ['submitted', 'order_issued', 'measures_applied'].includes(r.stage) && r.najiz_request_number);
    expect(filed.length).toBeGreaterThan(0);
    const base = {
      id: 'run-c', kind: 'status_check' as const, nafath_expires_at: null, nafath_sent: false, owner_phone_last4: '0100',
      started_at: new Date().toISOString(), stop_reason: null,
    };
    const cases = filed.map((r) => ({ debt_id: r.debt_id, full_name: r.full_name, ref_code: r.ref_code, amount: r.amount_outstanding, request_number: r.najiz_request_number }));
    const user = userEvent.setup();
    renderAt('/legal/filed', {
      ...demoSource,
      startNajizCheck: async () => {
        calls++;
        return { ...base, stage: 'waiting_nafath', nafath_number: '12', cases: cases.map((c) => ({ ...c, step: 'waiting' as const })) };
      },
      najizRun: async () => ({
        ...base, stage: 'done', nafath_number: null,
        cases: cases.map((c, i) => ({ ...c, step: 'checked' as const, najiz_status: i === 0 ? 'قيد المعالجة' : 'منتهي' })),
      }),
    }, 'ar');
    await user.click(await screen.findByRole('button', { name: ar('check.button') }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(ar('check.lead'))).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: ar('najiz.start') }));
    expect(await within(dialog).findByText(ar('check.doneTitle'))).toBeInTheDocument();
    expect(within(dialog).getByText('قيد المعالجة')).toBeInTheDocument();
    expect(within(dialog).getByText(ar('najizStatus.processing'))).toBeInTheDocument();
    // A status Talos does not know is shown as Najiz writes it, with no guessed meaning.
    if (cases.length > 1) expect(within(dialog).getAllByText('منتهي').length).toBeGreaterThan(0);
    expect(calls).toBe(1);
  });

  it('viewers do not see the status check button', async () => {
    renderAt('/legal/filed', withRole('viewer'));
    await screen.findByRole('tab', { name: new RegExp(en('legal.tab.filed')) });
    expect(screen.queryByRole('button', { name: en('check.button') })).not.toBeInTheDocument();
  });

  it('a stopped filing marks a note that may be on Najiz', async () => {
    const run = {
      id: 'run-m', kind: 'file' as const, stage: 'stopped' as const, nafath_number: null, nafath_expires_at: null, nafath_sent: false, owner_phone_last4: '0100',
      started_at: new Date().toISOString(), stop_reason: 'worker_lost' as const,
      cases: [{ debt_id: 'x', full_name: 'Nasir Mahmood', ref_code: 'DBT-2026-0019', amount: '2250.00', step: 'sending' as const, request_number: null }],
    };
    const user = userEvent.setup();
    renderAt('/legal', { ...demoSource, startNajizRun: async () => run, najizRun: async () => run });
    await user.click(await screen.findByRole('button', { name: en('legal.fileSelected', { count: 1 }) }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: en('najiz.start') }));
    expect(await screen.findByText(en('najiz.stop.worker_lost'))).toBeInTheDocument();
    expect(screen.getByText(en('najiz.maybeSent'))).toBeInTheDocument();
  });

  it('an approved case can get its request number by hand', async () => {
    const nasir = await legalCaseOf('Nasir Mahmood');
    const sent: unknown[] = [];
    const user = userEvent.setup();
    renderAt(`/legal/case/${nasir.debt_id}`, { ...demoSource, addLegalStatus: async (_id, input) => void sent.push(input) });
    await user.click(await screen.findByRole('button', { name: en('case.addStatus') }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText(en('case.statusLabel'))).toHaveValue('submitted');
    await user.type(within(dialog).getByLabelText(en('legal.col.request')), '401014800099999');
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    await waitFor(() => expect(sent).toEqual([{ status: 'submitted', najiz_request_number: '401014800099999' }]));
  });

  it('the filing pack is made from the case page, and says when a file could not be attached', async () => {
    const javed = await legalCaseOf('Javed Iqbal');
    const made: string[] = [];
    const user = userEvent.setup();
    renderAt(`/legal/case/${javed.debt_id}`, { ...demoSource, makePack: async (id) => (made.push(id), { url: null, notAttached: 2 }) });
    await user.click(await screen.findByRole('button', { name: en('case.packMake') }));
    expect(await screen.findByText(en('case.packMadeMissing', { count: 2 }))).toBeInTheDocument();
    expect(made).toEqual([javed.debt_id]);
  });

  it('viewers can see the pack card but not make one', async () => {
    const javed = await legalCaseOf('Javed Iqbal');
    renderAt(`/legal/case/${javed.debt_id}`, withRole('viewer'));
    expect(await screen.findByText(en('case.pack'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en('case.packMake') })).not.toBeInTheDocument();
  });

  it('a status entered by hand needs the Najiz request number', async () => {
    const omar = await legalCaseOf('Omar Farouk');
    const sent: unknown[] = [];
    const user = userEvent.setup();
    renderAt(`/legal/case/${omar.debt_id}`, { ...demoSource, addLegalStatus: async (_id, input) => void sent.push(input) });
    await user.click(await screen.findByRole('button', { name: en('case.addStatus') }));
    const dialog = await screen.findByRole('dialog');
    const number = within(dialog).getByLabelText(en('legal.col.request'));
    await user.clear(number);
    await user.type(number, '12-34');
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    expect(within(dialog).getByText(en('case.numberBad'))).toBeInTheDocument();
    expect(sent).toHaveLength(0);
    await user.clear(number);
    await user.type(number, '401014800012345');
    await user.selectOptions(within(dialog).getByLabelText(en('case.statusLabel')), 'order_issued');
    await user.type(within(dialog).getByLabelText(`${en('case.statusNote')} (${en('common.optional')})`), 'Text message from Najiz');
    await user.click(within(dialog).getByRole('button', { name: en('common.save') }));
    await waitFor(() => expect(sent).toEqual([{ status: 'order_issued', najiz_request_number: '401014800012345', note: 'Text message from Najiz' }]));
  });
});

describe('sign-up and onboarding (7.5)', () => {
  it('the login page leads to the plans: only one plan can be chosen, and every field is checked, in Arabic', async () => {
    const user = userEvent.setup();
    renderAt('/login', demoSource, 'ar');
    await user.click(await screen.findByRole('link', { name: ar('login.startTrial') }));
    expect(await screen.findByRole('heading', { name: ar('signup.chooseTitle') })).toBeInTheDocument();
    const plans = within(screen.getByRole('radiogroup', { name: ar('signup.plan') })).getAllByRole('radio');
    expect(plans).toHaveLength(3);
    expect(plans.filter((r) => (r as HTMLInputElement).checked)).toHaveLength(1);
    await user.click(screen.getByRole('radio', { name: ar('plan.najiz') }));
    await user.click(screen.getByRole('radio', { name: ar('plan.follow_up') }));
    expect(plans.filter((r) => (r as HTMLInputElement).checked)).toEqual([screen.getByRole('radio', { name: ar('plan.follow_up') })]);
    await user.click(screen.getByRole('button', { name: ar('signup.continueWith', { plan: ar('plan.follow_up') }) }));
    expect(await screen.findByRole('heading', { name: ar('signup.detailsTitle') })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: ar('signup.submit') }));
    expect(screen.getByText(ar('signup.phoneBad'))).toBeInTheDocument();
    expect(screen.getByText(ar('signup.emailBad'))).toBeInTheDocument();
    expect(screen.getByText(ar('signup.crBad'))).toBeInTheDocument();
    expect(screen.getByText(ar('reset.tooShort'))).toBeInTheDocument();
    expect(screen.getByText(ar('signup.acceptNeeded'))).toBeInTheDocument();
    // Back to the plans keeps the choice.
    await user.click(screen.getByRole('button', { name: ar('signup.change') }));
    expect(await screen.findByRole('radio', { name: ar('plan.follow_up') })).toBeChecked();
  });

  it('each plan says it has everything in the plan before it, then lists only what it adds', async () => {
    renderAt('/signup');
    const card = (await screen.findByRole('radio', { name: en('plan.najiz') })).closest('label')!;
    const items = within(card).getAllByRole('listitem').map((li) => li.textContent);
    expect(items[0]).toBe(en('signup.everythingIn', { plan: en('plan.legal') }));
    expect(items.slice(1)).toEqual(NEW_IN_PLAN.najiz.map((k) => en(k)));
    const first = screen.getByRole('radio', { name: en('plan.follow_up') }).closest('label')!;
    expect(within(first).getAllByRole('listitem').map((li) => li.textContent)).toEqual(NEW_IN_PLAN.follow_up.map((k) => en(k)));
  });

  it('the plan comes from the website link; a company that already has an account is told so', async () => {
    const user = userEvent.setup();
    renderAt('/signup?plan=najiz&period=yearly');
    expect(await screen.findByRole('radio', { name: en('plan.najiz') })).toBeChecked();
    expect(screen.getByRole('radio', { name: en('signup.yearly') })).toBeChecked();
    await user.click(screen.getByRole('button', { name: en('signup.continueWith', { plan: en('plan.najiz') }) }));
    expect(await screen.findByText(en('signup.planPeriod', { plan: en('plan.najiz'), period: en('signup.yearly') }))).toBeInTheDocument();
    await user.type(screen.getByLabelText(en('signup.fullName')), 'Khalid Al-Nokhba');
    await user.type(screen.getByLabelText(en('signup.phone')), '0500000100');
    await user.type(screen.getByLabelText(en('signup.email')), 'khalid@alnokhba.example');
    await user.type(screen.getByLabelText(en('login.password')), 'a long enough password');
    await user.type(screen.getByLabelText(en('signup.legalName')), 'Al Nokhba Delivery Co.');
    await user.type(screen.getByLabelText(en('signup.cr')), '7000000000');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: en('signup.submit') }));
    expect(await screen.findByText(en('error.company_exists'))).toBeInTheDocument();
  });

  it('a new company goes from sign-up to setup, step by step, with a progress bar', async () => {
    const signed: unknown[] = [];
    const user = userEvent.setup({ applyAccept: false });
    renderAt('/signup', { ...withRole('owner'), signUp: async (i) => void signed.push(i) });
    await user.click(await screen.findByRole('button', { name: en('signup.continueWith', { plan: en('plan.legal') }) }));
    await user.type(await screen.findByLabelText(en('signup.fullName')), 'Khalid');
    await user.type(screen.getByLabelText(en('signup.phone')), '0500000100');
    await user.type(screen.getByLabelText(en('signup.email')), 'k@alnokhba.example');
    await user.type(screen.getByLabelText(en('login.password')), 'a long enough password');
    await user.type(screen.getByLabelText(en('signup.legalName')), 'Al Nokhba Delivery Co.');
    await user.type(screen.getByLabelText(en('signup.cr')), '4030000000');
    expect(screen.getByRole('link', { name: en('signup.terms') })).toHaveAttribute('href', expect.stringMatching(/\/en\/terms\/$/));
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: en('signup.submit') }));
    expect(await screen.findByRole('heading', { name: en('welcome.title') })).toBeInTheDocument();
    expect(signed).toEqual([expect.objectContaining({ plan: 'legal', period: 'monthly', cr_number: '4030000000', accepted_terms: true })]);
    expect(screen.getByText(en('welcome.progress', { done: 0, total: 7 }))).toBeInTheDocument();

    // Company: the unified number is checked, and the commercial registration must be a PDF.
    await user.click(screen.getByRole('button', { name: en('welcome.saveNext') }));
    expect(screen.getByText(en('welcome.unifiedBad'))).toBeInTheDocument();
    await user.type(screen.getByLabelText(en('welcome.unified')), '7000000001');
    const cr = screen.getByLabelText(en('welcome.file.cr'));
    await user.upload(cr, new File(['x'], 'cr.png', { type: 'image/png' }));
    expect(await screen.findByText(en('welcome.pdfOnly'))).toBeInTheDocument();
    await user.upload(cr, new File(['%PDF-'], 'cr.pdf', { type: 'application/pdf' }));
    expect(await screen.findByText('cr.pdf')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en('welcome.saveNext') }));

    // Owner: the ID number is checked, then only its last four digits are shown.
    expect(await screen.findByRole('heading', { name: en('welcome.step.owner') })).toBeInTheDocument();
    expect(screen.getByText(en('welcome.progress', { done: 1, total: 7 }))).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: en('idtype.iqama') }));
    await user.type(screen.getByLabelText(en('welcome.idNumber')), '1000000100');
    await user.click(screen.getByRole('button', { name: en('welcome.saveNext') }));
    expect(screen.getByText(en('welcome.idBadIqama'))).toBeInTheDocument();
    await user.clear(screen.getByLabelText(en('welcome.idNumber')));
    await user.type(screen.getByLabelText(en('welcome.idNumber')), '2000000100');
    await user.click(screen.getByRole('button', { name: en('welcome.saveNext') }));
    expect(screen.getByText(en('welcome.idCheck'))).toBeInTheDocument(); // a mistyped digit is caught
    await user.clear(screen.getByLabelText(en('welcome.idNumber')));
    await user.type(screen.getByLabelText(en('welcome.idNumber')), '2000000105');
    await user.click(screen.getByRole('button', { name: en('welcome.saveNext') }));
    expect(await screen.findByRole('heading', { name: en('welcome.step.bank') })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: new RegExp(en('welcome.step.owner')) }));
    expect(await screen.findByText(en('welcome.idSaved', { last4: '0105' }))).toBeInTheDocument();

    // Authorization: the letter to sign is a Word file to download.
    await user.click(screen.getByRole('button', { name: new RegExp(en('welcome.step.authorization')) }));
    expect(await screen.findByRole('link', { name: en('welcome.authDownload') })).toHaveAttribute('download', 'authorization-letter.docx');
    // The owner's letter comes with the company's details already in it (7.5c).
    expect(screen.getByText(en('welcome.auth1Filled'))).toBeInTheDocument();

    // WhatsApp: the company says whether the number stays on the Business app, then Meta's window opens.
    await user.click(screen.getByRole('button', { name: new RegExp(en('welcome.step.whatsapp')) }));
    const connect = await screen.findByRole('button', { name: en('wa.connect') });
    expect(connect).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: new RegExp(en('wa.app')) }));
    // The guide shows each step of Meta's window, for a number kept on the Business app.
    expect(screen.getByText(en('wa.guide.code.app'))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: en('wa.guide.newAccount') })).toHaveAttribute('href', 'https://www.facebook.com/r.php');
    await user.click(connect);
    expect(await screen.findByText(en('wa.before'))).toBeInTheDocument();
    expect(screen.getByText(en('wa.appInUse.yes'))).toBeInTheDocument();
    expect(await screen.findByText(en('welcome.progress', { done: 3, total: 7 }))).toBeInTheDocument();
  });

  it('WhatsApp: after Meta\'s window closed early, help for that step, the step marked, and a setup call', async () => {
    const stopped: DataSource = {
      ...demoSource,
      me: async () => ({ ...(await demoSource.me()), user: { id: 'u-owner', fullName: 'Owner', role: 'owner' } }),
      whatsapp: async () => ({
        ...(await demoSource.whatsapp()),
        number: null,
        last_stop: { outcome: 'cancelled', step: 'PHONE_NUMBER_VERIFICATION', message: null, at: new Date().toISOString() },
      }),
    };
    const user = userEvent.setup();
    renderAt('/settings/whatsapp', stopped, 'ar');
    expect(await screen.findByText(ar('wa.stuck.at', { step: ar('wa.guide.code') }))).toBeInTheDocument();
    expect(screen.getByText(ar('wa.stuck.code'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: ar('wa.connectAgain') })).toBeDisabled();
    const call = screen.getByRole('link', { name: ar('wa.call') });
    expect(call.getAttribute('href')).toMatch(/^https:\/\/wa\.me\/966500000123\?text=/);
    await user.click(screen.getByRole('radio', { name: new RegExp(ar('wa.api')) }));
    const stuck = screen.getByText(ar('wa.guide.code.api')).closest('li')!;
    expect(stuck).toHaveAttribute('aria-current', 'step');
    // A number that is not a Saudi mobile is caught before Meta's window opens.
    await user.type(screen.getByLabelText(ar('wa.typed.number')), '12345');
    expect(screen.getByText(ar('wa.typed.numberBad'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: ar('wa.connectAgain') })).toBeDisabled();
  });

  it('Meta\'s window: screens matched to the guide, numbers and the filled-in details as Meta wants them', () => {
    expect(guideStepOf('PHONE_NUMBER_VERIFICATION')).toBe('code');
    expect(guideStepOf('PHONE_NUMBER_SETUP')).toBe('number');
    expect(guideStepOf('BUSINESS_ACCOUNT_SELECTION')).toBe('business');
    expect(guideStepOf('LOGIN')).toBe('signin');
    expect(guideStepOf('PERMISSIONS')).toBe('finish');
    expect(guideStepOf('SOMETHING_NEW')).toBeNull();
    expect(guideStepOf(null)).toBeNull();
    expect(saudiMobile('0551234567')).toEqual({ code: 966, number: '551234567' });
    expect(saudiMobile('+966 55 123 4567')).toEqual({ code: 966, number: '551234567' });
    expect(saudiMobile('551234567')).toEqual({ code: 966, number: '551234567' });
    expect(saudiMobile('0123456789')).toBeNull();
    const pre = { business: { name: 'Co', email: 'a@b.example', timezone: 'UTC+03:00' }, phone: { displayName: 'Co' } };
    expect(prefillSetup(pre, { number: '0551234567', website: 'co.example' })).toEqual({
      business: { name: 'Co', email: 'a@b.example', timezone: 'UTC+03:00', address: { country: 'SA' }, website: 'https://co.example', phone: { code: 966, number: '551234567' } },
      phone: { displayName: 'Co' },
    });
    expect(prefillSetup(null, {})).toEqual({});
  });

  it('settings, then WhatsApp: the number and what WhatsApp still has to approve; staff cannot change it', async () => {
    renderAt('/settings/whatsapp', demoSource, 'ar');
    expect(await screen.findByRole('heading', { name: ar('wa.title') })).toBeInTheDocument();
    expect(screen.getByText(ar('wa.step.templates', { approved: 12, total: 12 }))).toBeInTheDocument();
    expect(screen.getByText('+966551234567')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ar('wa.disconnect') })).not.toBeInTheDocument();
  });

  it('a company still setting up sees a banner on every page that leads to setup', async () => {
    const user = userEvent.setup();
    renderAt('/debtors', {
      ...demoSource,
      me: async () => ({ ...(await demoSource.me()), client: { ...(await demoSource.me()).client!, status: 'onboarding' } }),
    }, 'ar');
    await user.click(await screen.findByRole('link', { name: ar('welcome.bannerCta') }));
    expect(await screen.findByRole('heading', { name: ar('welcome.title') })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: ar('welcome.bannerCta') })).not.toBeInTheDocument();
  });
});

// ------------------------------------------------------------ billing (7.6)

describe('billing (7.6)', () => {
  it('a mistyped card number is caught before the card leaves the page', () => {
    expect(luhnOk('4111111111111111')).toBe(true);
    expect(luhnOk('4201320111111010')).toBe(true);
    expect(luhnOk('4111111111111112')).toBe(false);
    expect(luhnOk('4111')).toBe(false);
  });

  it('billing is a Settings tab for owners and admins only', async () => {
    demoBilling.set('active', false);
    renderAt('/settings/billing');
    expect(await screen.findByText(en('billing.ownersOnly'))).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: en('settings.tab.billing') })).not.toBeInTheDocument();
  });

  for (const lang of ['en', 'ar'] as const) {
    const tr = lang === 'en' ? en : ar;
    it(`during the trial the owner adds a card: checked on the page, then confirmed with the bank (${lang})`, async () => {
      demoBilling.set('trial');
      const user = userEvent.setup();
      renderAt('/settings/billing', demoSource, lang);
      expect(await screen.findByText(tr('billing.card.none'))).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: tr('settings.tab.billing') })).toHaveAttribute('aria-selected', 'true');
      // Every payment gets a tax invoice, so the national address comes first (7.8).
      expect(await screen.findByText(tr('billing.details.needed'))).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: tr('billing.details.save') }));
      expect(screen.getAllByText(tr('billing.details.required'))).toHaveLength(5);
      await user.type(screen.getByLabelText(tr('billing.details.building')), '77a88');
      expect(screen.getByLabelText(tr('billing.details.building'))).toHaveValue('7788');
      await user.type(screen.getByLabelText(tr('billing.details.postal')), '2343');
      await user.type(screen.getByLabelText(tr('billing.details.street')), 'Prince Sultan Road');
      await user.type(screen.getByLabelText(tr('billing.details.district')), 'Al Rawdah');
      await user.type(screen.getByLabelText(tr('billing.details.city')), 'Jeddah');
      await user.type(screen.getByLabelText(tr('billing.details.vat')), '123');
      await user.click(screen.getByRole('button', { name: tr('billing.details.save') }));
      expect(await screen.findByText(tr('billing.details.badPostal'))).toBeInTheDocument();
      expect(screen.getByText(tr('billing.details.badVat'))).toBeInTheDocument();
      await user.type(screen.getByLabelText(tr('billing.details.postal')), '5');
      await user.clear(screen.getByLabelText(tr('billing.details.vat')));
      await user.click(screen.getByRole('button', { name: tr('billing.details.save') }));
      expect(await screen.findByText(tr('billing.details.saved'))).toBeInTheDocument();
      expect(await screen.findByText(tr('billing.details.vatNone'))).toBeInTheDocument();
      expect(screen.queryByText(tr('billing.details.needed'))).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: tr('billing.card.add') }));
      await user.click(screen.getByRole('button', { name: tr('billing.form.submit') }));
      expect(await screen.findByText(tr('billing.form.badNumber'))).toBeInTheDocument();
      expect(screen.getByText(tr('billing.form.badExpiry'))).toBeInTheDocument();

      await user.type(screen.getByLabelText(tr('billing.form.name')), 'Khalid Al Nokhba');
      await user.type(screen.getByLabelText(tr('billing.form.number')), '4111111111111111');
      await user.type(screen.getByLabelText(tr('billing.form.expiry')), '1230');
      await user.type(screen.getByLabelText(tr('billing.form.cvc')), '123');
      await user.click(screen.getByRole('button', { name: tr('billing.form.submit') }));
      // Back from the bank: the card is saved, nothing charged during the trial.
      expect(await screen.findByRole('img', { name: tr('billing.card.ending', { last4: '1111' }) })).toBeInTheDocument();
      expect(await screen.findByText(tr('billing.cardSaved'))).toBeInTheDocument();
      expect(demoBilling.state.charges).toHaveLength(0);
    });
  }

  for (const lang of ['en', 'ar'] as const) {
    const tr = lang === 'en' ? en : ar;
    it(`every payment has its tax invoice to download, and the details printed on it (${lang})`, async () => {
      demoBilling.set('active');
      const user = userEvent.setup();
      renderAt('/settings/billing', demoSource, lang);
      const panel = (await screen.findByRole('heading', { name: tr('billing.invoices.title') })).closest('section')!;
      expect(within(panel).getByText('TLS-000001')).toBeInTheDocument();
      expect(within(panel).getByText('TLS-000002')).toBeInTheDocument();
      expect(within(panel).getAllByText(tr('billing.invoices.ready'))).toHaveLength(2);
      await user.click(within(panel).getByRole('button', { name: tr('billing.invoices.download', { number: 'TLS-000002', format: 'PDF' }) }));
      expect(await screen.findByText(tr('billing.invoices.sample'))).toBeInTheDocument();

      const details = screen.getByRole('heading', { name: tr('billing.details.title') }).closest('section')!;
      expect(within(details).getByText('310000000000003')).toBeInTheDocument();
      expect(within(details).getByText('23435')).toBeInTheDocument();
      await user.click(within(details).getByRole('button', { name: tr('billing.details.edit') }));
      expect(within(details).getByLabelText(tr('billing.details.building'))).toHaveValue('7788');
      await user.click(within(details).getByRole('button', { name: tr('common.cancel') }));
      expect(within(details).queryByLabelText(tr('billing.details.building'))).not.toBeInTheDocument();
    });
  }

  it('an invoice still with ZATCA cannot be downloaded yet', async () => {
    demoBilling.set('active');
    demoInvoices.lastWaiting = true;
    renderAt('/settings/billing');
    const panel = (await screen.findByRole('heading', { name: en('billing.invoices.title') })).closest('section')!;
    expect(await within(panel).findByText(en('billing.invoices.waiting'))).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: en('billing.invoices.download', { number: 'TLS-000002', format: 'PDF' }) })).not.toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: en('billing.invoices.download', { number: 'TLS-000001', format: 'PDF' }) })).toBeInTheDocument();
  });

  it('invoice notifications read in both languages', () => {
    const n = { id: 'i1', kind: 'system' as const, title: 'x', target_table: 'billing', target_id: null, read_at: null, created_at: '2026-11-27T10:00:00Z', data: { event: 'invoice_ready' as const, number: 'TLS-000001', amount: '230.00' } };
    expect(notificationText(n, (k, v) => translate('en', k, v))).toBe(en('note.invoice_ready', { number: 'TLS-000001' }));
    expect(notificationText(n, (k, v) => translate('ar', k, v))).toBe(ar('note.invoice_ready', { number: 'TLS-000001' }));
    const c = { ...n, data: { event: 'credit_note_ready' as const, number: 'TLS-CN-000003', amount: '115.00' } };
    expect(notificationText(c, (k, v) => translate('en', k, v))).toBe('Credit note TLS-CN-000003: SAR 115 refunded');
  });

  it('when a payment failed, every page says Talos stopped, and the owner can pay at once', async () => {
    demoBilling.set('unpaid');
    const user = userEvent.setup();
    renderAt('/');
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(en('billing.banner.payment_needed'));
    await user.click(within(banner).getByRole('link', { name: en('billing.banner.cta') }));
    const pay = await screen.findByRole('button', { name: en('billing.payNow', { amount: en('money.amount', { amount: '115.00' }) }) });
    await user.click(pay);
    expect(await screen.findByText(en('billing.paid'))).toBeInTheDocument();
    expect(await screen.findByText(en('billing.status.active'))).toBeInTheDocument();
  });

  it('others are told to ask the owner, with no button', async () => {
    demoBilling.set('unpaid');
    renderAt('/', withRole('staff'), 'ar');
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(ar('billing.banner.askOwner'));
    expect(within(banner).queryByRole('link')).not.toBeInTheDocument();
  });

  it('cancelling asks first, keeps the service to the end of the period, and can be undone', async () => {
    demoBilling.set('active');
    const user = userEvent.setup();
    renderAt('/settings/billing', demoSource, 'ar');
    await user.click(await screen.findByRole('button', { name: ar('billing.cancel.title') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: ar('billing.cancel.confirm') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const keep = await screen.findByRole('button', { name: ar('billing.keep') });
    expect(demoBilling.state.cancel_at_period_end).toBe(true);
    await user.click(keep);
    expect(await screen.findByText(ar('billing.cancel.undone'))).toBeInTheDocument();
    expect(demoBilling.state.cancel_at_period_end).toBe(false);
  });

  it('billing notifications read in both languages and lead to billing', () => {
    const n = { id: 'b1', kind: 'system' as const, title: 'x', target_table: 'billing', target_id: null, read_at: null, created_at: '2026-11-26T10:00:00Z', data: { event: 'billing_paid' as const, amount: '1150.00' } };
    expect(notificationText(n, (k, v) => translate('en', k, v))).toBe(en('note.billing_paid', { amount: '1,150' }));
    expect(notificationText(n, (k, v) => translate('ar', k, v))).toBe(ar('note.billing_paid', { amount: '1,150' }));
    expect(notificationLink(n)).toBe('/settings/billing');
  });
});

describe('plans (7.7)', () => {
  const money = (tr: typeof en, amount: string) => tr('money.amount', { amount });
  const after = () => demoBilling.set('active', false);

  for (const lang of ['en', 'ar'] as const) {
    const tr = lang === 'en' ? en : ar;
    it(`the billing page shows the active debtors the plan covers (${lang})`, async () => {
      demoBilling.set('active');
      renderAt('/settings/billing', demoSource, lang);
      const b = demoBilling.state;
      const text = tr('billing.debtors', { count: b.active_debtors, limit: 250 });
      expect(await screen.findByText(text)).toBeInTheDocument();
      const meter = screen.getByRole('meter', { name: text });
      expect(meter).toHaveAttribute('aria-valuenow', String(b.active_debtors));
      expect(meter).toHaveAttribute('aria-valuemax', '250');
      expect(screen.getByText(tr('billing.debtorsNote', { limit: 250 }))).toBeInTheDocument();
      after();
    });
  }

  it('during the trial, a new plan starts at once and nothing is charged before the trial ends', async () => {
    demoBilling.set('trial');
    const user = userEvent.setup();
    renderAt('/settings/billing');
    await user.click(await screen.findByRole('button', { name: en('billing.changePlan') }));
    const dialog = await screen.findByRole('dialog', { name: en('plan.change.title') });
    expect(within(dialog).getByText(en('plan.change.current'), { selector: '.plan-card-state' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: en('plan.follow_up') }));
    expect(within(dialog).getAllByText(/^Starts now\. Nothing is charged before/)).toHaveLength(2);
    await user.click(within(dialog).getByRole('button', { name: en('plan.change.confirmNow', { plan: en('plan.follow_up') }) }));
    expect(await screen.findByText(en('plan.change.doneNow', { plan: en('plan.follow_up') }))).toBeInTheDocument();
    expect(demoBilling.state.plan).toBe('follow_up');
    expect(await screen.findByRole('heading', { name: en('billing.planName', { plan: en('plan.follow_up') }) })).toBeInTheDocument();
    after();
  });

  it('during a paid period, a smaller plan waits for the renewal, and can be taken back (Arabic)', async () => {
    demoBilling.set('active');
    const user = userEvent.setup();
    renderAt('/settings/billing', demoSource, 'ar');
    await user.click(await screen.findByRole('button', { name: ar('billing.changePlan') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: ar('plan.legal') }));
    // A smaller plan: what the current plan adds stops when the change starts.
    expect(within(dialog).getByText(ar('plan.change.less'))).toBeInTheDocument();
    const confirm = within(dialog).getAllByRole('button').find((x) => x.textContent?.startsWith('التغيير في'))!;
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(demoBilling.state).toMatchObject({ plan: 'najiz', next_plan: 'legal', next_billing_period: 'monthly' });
    // The renewal line shows what the renewal will cost: the Legal plan's price.
    await waitFor(() => expect(document.querySelector('.billing-lines')).toHaveTextContent('80.50'));
    const keep = await screen.findByRole('button', { name: ar('billing.keepPlan', { plan: ar('plan.najiz') }) });
    await user.click(keep);
    expect(await screen.findByText(ar('plan.change.kept', { plan: ar('plan.najiz') }))).toBeInTheDocument();
    expect(demoBilling.state.next_plan).toBeNull();
    after();
  });

  it('a bigger plan during a paid period starts now, paying only the days left', async () => {
    demoBilling.set('active', true, 'legal');
    const due = demoBilling.state.options.find((o) => o.plan === 'najiz' && o.period === 'monthly')!.due_now!;
    expect(due).toBeTruthy();
    const user = userEvent.setup();
    renderAt('/settings/billing');
    await user.click(await screen.findByRole('button', { name: en('billing.changePlan') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: en('plan.najiz') }));
    expect(
      within(dialog).getByText(en('plan.change.upgrade', { due: money(en, due.amount), last4: '1010', amount: money(en, '115.00') })),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: en('plan.change.confirmPay', { amount: money(en, due.amount) }) }));
    expect(await screen.findByText(en('plan.change.doneNow', { plan: en('plan.najiz') }))).toBeInTheDocument();
    expect(demoBilling.state.plan).toBe('najiz');
    expect(await screen.findByText(`${en('billing.charge.upgrade')}: ${en('plan.najiz')}`)).toBeInTheDocument();
    after();
  });

  it('there is no plan change while the subscription is cancelled', async () => {
    demoBilling.set('cancelling');
    renderAt('/settings/billing');
    expect(await screen.findByRole('button', { name: en('billing.keep') })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en('billing.changePlan') })).not.toBeInTheDocument();
    after();
  });

  it('on Follow-up, the legal file can be read but not acted on, and the owner is shown the way to plans', async () => {
    demoBilling.set('active', true, 'follow_up');
    renderAt('/legal');
    expect(await screen.findByText('Bilal Ahmed')).toBeInTheDocument();
    expect(screen.getByText(en('plan.needed.legal'))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: en('plan.needed.see') })).toHaveAttribute('href', '/settings/billing');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en('legal.fileSelected', { count: 1 }) })).not.toBeInTheDocument();
    after();
  });

  it('on Follow-up, a case cannot be approved (Arabic, staff are told to ask)', async () => {
    demoBilling.set('active', false, 'follow_up');
    const fahad = (await demoSource.legal()).find((r) => r.stage === 'to_approve')!;
    renderAt(`/legal/case/${fahad.debt_id}`, withRole('staff'), 'ar');
    expect(await screen.findByText(ar('plan.needed.ask'), { exact: false })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ar('case.approve') })).not.toBeInTheDocument();
    after();
  });

  it('on Legal, approving works but filing on Najiz is the Najiz plan', async () => {
    demoBilling.set('active', true, 'legal');
    renderAt('/legal');
    expect(await screen.findByText(en('plan.needed.najiz'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en('legal.fileSelected', { count: 1 }) })).not.toBeInTheDocument();
    after();
  });

  it('a refusal for the plan or its limit says so in plain words', () => {
    const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate('ar', k, v);
    expect(errorText(new ApiError(409, 'debtor_limit', 'x', [], { limit: 250, active: 250 }), t)).toBe(ar('error.debtor_limit', { limit: 250 }));
    expect(errorText(new ApiError(402, 'plan_needed', 'x', [], { plan: 'najiz' }), t)).toBe(ar('error.plan_needed', { plan: ar('plan.najiz') }));
    expect(errorText(new ApiError(409, 'custom_plan', 'x'), t)).toBe(ar('error.custom_plan'));
    const n = { id: 'p1', kind: 'system' as const, title: 'x', target_table: 'billing', target_id: null, read_at: null, created_at: '2026-12-06T10:00:00Z', data: { event: 'plan_changed' as const, plan: 'najiz' as const } };
    expect(notificationText(n, (k, v) => translate('en', k, v))).toBe(en('note.plan_changed', { plan: en('plan.najiz') }));
    expect(notificationLink(n)).toBe('/settings/billing');
  });
});

describe('the authorization letter (7.5c)', () => {
  it('owners and admins download it filled in from the API; others get the blank one', async () => {
    const { httpSource } = await import('../api/http');
    expect(httpSource.authorizationLetterUrl()).toBe('/api/onboarding/authorization-letter');
    expect(httpSource.authorizationTemplateUrl()).not.toContain('/api/');
  });
});
