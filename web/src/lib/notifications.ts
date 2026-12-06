import type { Notification } from '../api/types';
import type { I18n } from '../i18n';
import { groupDigits } from './money';

/**
 * The text of a notification in the reader's language, built from its details
 * (`data.event`, migration 0007). Older notifications without details keep the
 * title the API stored.
 */
export function notificationText(n: Notification, t: I18n['t'], formatDate?: I18n['formatDate']): string {
  const d = n.data;
  if (!d) return n.title;
  const vars = {
    date: d.date ? (formatDate ? formatDate(d.date, { day: 'numeric', month: 'long', year: 'numeric' }) : d.date.slice(0, 10)) : '',
    name: d.name ?? '',
    ref: d.ref ?? '',
    amount: d.amount ? groupDigits(d.amount) : '',
    reminders: d.reminders ?? 0,
    number: d.number ?? '',
    status: d.status ?? '',
    phone: d.phone ?? '',
    language: d.language ? t(`lang.${d.language}` as Parameters<typeof t>[0]) : '',
    plan: d.plan ? t(`plan.${d.plan}` as Parameters<typeof t>[0]) : '',
  };
  const event = d.event ?? legacyEvent(n);
  switch (event) {
    case 'summary': {
      const s = d.summary ?? {};
      return t('note.summary', {
        sent: s.reminders_sent ?? 0,
        replies: s.replies ?? 0,
        promises: s.promises ?? 0,
        payments: s.payments_to_review ?? 0,
      });
    }
    case 'receipt':
      return d.amount ? t('note.payment_to_review', vars) : t('note.receipt', vars);
    case 'dispute':
    case 'needs_reply':
    case 'reply_held':
    case 'legal_ready':
    case 'replied_after_last':
    case 'promise_broken':
    case 'promise_partly':
    case 'not_sent':
    case 'send_failed':
    case 'maybe_not_sent':
    case 'najiz_filed':
    case 'najiz_stopped':
    case 'najiz_status':
    case 'setup_done':
    case 'billing_paid':
    case 'billing_failed':
    case 'trial_ending':
    case 'trial_ended':
    case 'renewal_soon':
    case 'subscription_cancelled':
    case 'subscription_ended':
    case 'invoice_ready':
    case 'credit_note_ready':
    case 'invoice_rejected':
    case 'invoice_details_needed':
    case 'whatsapp_connected':
    case 'whatsapp_problem':
    case 'template_refused':
    case 'whatsapp_name_declined':
    case 'whatsapp_quality':
    case 'receipt_again':
    case 'file_sent':
    case 'held_expired':
    case 'plan_changed':
      return t(`note.${event}`, vars);
    default:
      return n.title;
  }
}

function legacyEvent(n: Notification): string | undefined {
  switch (n.kind) {
    case 'payment_to_review':
      return 'receipt';
    case 'reply':
      return 'needs_reply';
    case 'dispute':
    case 'promise_broken':
    case 'legal_ready':
      return n.kind;
    case 'system':
      return n.data?.summary ? 'summary' : undefined;
    default:
      return undefined;
  }
}

/** Where a notification leads: the legal case for Najiz news, the debtor's page when it is about one debtor. */
export function notificationLink(n: Notification): string | null {
  const event = n.data?.event ?? legacyEvent(n);
  if (event === 'receipt' || event === 'dispute') return '/approvals';
  // Najiz news about one case opens that case.
  if ((event === 'najiz_filed' || event === 'najiz_status') && n.target_table === 'app.debts' && n.target_id) return `/legal/case/${n.target_id}`;
  if (n.data?.debtor_id) return `/debtors/${n.data.debtor_id}`;
  if (event === 'legal_ready' || event === 'najiz_stopped') return '/legal';
  if (n.target_table === 'billing') return '/settings/billing';
  if (n.target_table === 'sender_numbers') return '/settings/whatsapp';
  return null;
}
