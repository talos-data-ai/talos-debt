import { Bot, Send, UserRound } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useConversation, useReplyToDebtor, useSetAssistant } from '../api/hooks';
import { ApiError } from '../api/source';
import { useI18n } from '../i18n';
import { useCanEdit } from './actions';
import { errorText, useToast } from './ui';

const MAX = 1000;

/**
 * Who answers this debtor on WhatsApp, and a box for staff to reply by hand
 * (1.15). A reply by hand takes the conversation over; "hand back" lets the
 * assistant answer again. WhatsApp allows free text only within 24 hours of
 * the person's last message: after that, staff send a reminder instead.
 */
export function ReplyPanel({ debtorId, onRemind }: { debtorId: string; onRemind?: () => void }) {
  const { t, formatDate, formatTime } = useI18n();
  const canEdit = useCanEdit();
  const conv = useConversation(debtorId);
  const send = useReplyToDebtor();
  const toggle = useSetAssistant();
  const toast = useToast();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  const c = conv.data;
  if (!c) return null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const clean = text.trim();
    if (!clean) {
      setError(t('common.required'));
      return;
    }
    setError(null);
    send.mutate(
      { debtorId, text: clean },
      {
        onSuccess: () => {
          setText('');
          toast(t('reply.sent'));
        },
        onError: (err) => setError(errorText(err, t)),
      },
    );
  };

  const switchTo = (on: boolean) =>
    toggle.mutate(
      { debtorId, on },
      {
        onSuccess: () => toast(t(on ? 'reply.handedBack' : 'reply.tookOver')),
        onError: (err) => toast(errorText(err, t), 'error'),
      },
    );

  const until = c.window_closes_at
    ? `${formatDate(c.window_closes_at, { weekday: 'long', day: 'numeric', month: 'long' })} ${formatTime(c.window_closes_at)}`
    : null;
  const blockedText =
    c.blocked && c.blocked !== 'window_closed' && c.blocked !== 'outside_working_hours'
      ? errorText(new ApiError(409, c.blocked, c.blocked), t)
      : null;

  return (
    <section className={`reply-panel${c.assistant ? '' : ' reply-staff'}`} aria-labelledby={`${id}-title`}>
      <div className="reply-head">
        <span className="reply-who" aria-hidden="true">
          {c.assistant ? <Bot size={18} /> : <UserRound size={18} />}
        </span>
        <div className="reply-status">
          <h3 id={`${id}-title`} className="reply-title">
            {c.assistant
              ? t('reply.assistantOn')
              : c.taken_over_by
                ? t('reply.staffOn', { name: c.taken_over_by })
                : t('reply.staffOnUnknown')}
          </h3>
          <p className="reply-note">{c.assistant ? t('reply.assistantOnNote') : t('reply.staffOnNote')}</p>
        </div>
        {canEdit && (
          <button type="button" className="btn btn-quiet btn-small" disabled={toggle.isPending} onClick={() => switchTo(!c.assistant)}>
            {c.assistant ? t('reply.takeOver') : t('reply.handBack')}
          </button>
        )}
      </div>

      {canEdit &&
        (c.blocked === 'window_closed' ? (
          <div className="reply-closed">
            <p>{t('reply.windowClosed')}</p>
            {onRemind && (
              <button type="button" className="btn btn-quiet btn-small" onClick={onRemind}>
                <Send size={15} aria-hidden="true" className="flip-rtl" />
                {t('reply.sendReminder')}
              </button>
            )}
          </div>
        ) : (
          <form className="reply-form" onSubmit={onSubmit} noValidate>
            <div className={`field${error ? ' field-error' : ''}`}>
              <label htmlFor={`${id}-text`}>{t('reply.label')}</label>
              <textarea
                id={`${id}-text`}
                dir="auto"
                rows={3}
                maxLength={MAX}
                value={text}
                onChange={(e) => setText(e.target.value)}
                aria-invalid={error ? true : undefined}
                aria-describedby={`${id}-hint${error ? ` ${id}-err` : ''}`}
              />
              {error && (
                <p id={`${id}-err`} className="field-msg" role="alert">
                  {error}
                </p>
              )}
            </div>
            <div className="reply-foot">
              <p id={`${id}-hint`} className="reply-hint">
                {blockedText ??
                  (c.blocked === 'outside_working_hours'
                    ? t('reply.outsideHours', {
                        start: c.working_hours.start,
                        end: c.working_hours.end,
                      })
                    : until
                      ? `${t('reply.windowUntil', { time: until })} ${t('reply.rule')}`
                      : t('reply.rule'))}
              </p>
              <button type="submit" className="btn btn-primary" disabled={send.isPending || Boolean(c.blocked)}>
                <Send size={16} aria-hidden="true" className="flip-rtl" />
                {t('reply.send')}
              </button>
            </div>
          </form>
        ))}
    </section>
  );
}
