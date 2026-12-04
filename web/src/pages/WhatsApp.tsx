/**
 * The company's own WhatsApp number (Talos as a Meta Tech Provider, API 0013).
 * In Settings (a tab) and in setup (a step). Before: a short choice (does the
 * number stay on the WhatsApp Business app?) and Meta's sign-up window. After:
 * the number, and the three things WhatsApp must approve before the first
 * reminder, in the order they happen. Meta's window is the moment here, so
 * the screen itself stays still.
 *
 * Connecting is made short: Meta's window is filled in with what Talos already
 * knows (Meta's pre-filled data), a guide shows each step of the window, and if
 * the window is closed early the screen shows help for the step it stopped on
 * and Talos's team is told, so someone can call.
 */
import { CheckCircle2, Clock3, MessageCircle, XCircle } from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '../api/source';
import { useConnectWhatsApp, useDisconnectWhatsApp, useMe, useRecordWhatsAppStop, useRetryWhatsApp, useWhatsApp } from '../api/hooks';
import type { WhatsAppConnection } from '../api/types';
import { ErrorState, Loading } from '../components/bits';
import { Dialog, Field, FormError, errorText, useToast } from '../components/ui';
import { useI18n, type MessageKey } from '../i18n';
import { prefillSetup, runEmbeddedSignup, saudiMobile, SignupStopped } from '../lib/embeddedSignup';

type Num = NonNullable<WhatsAppConnection['number']>;

const STATUS_TONE: Record<Num['status'], string> = { active: 'green', connecting: 'amber', restricted: 'red', disabled: 'red' };
const NAME_TONE: Record<Num['name_status'], string> = { approved: 'green', pending: 'amber', declined: 'red', unknown: 'neutral' };
const QUALITY_TONE: Record<string, string> = { green: 'green', yellow: 'amber', red: 'red', unknown: 'neutral' };

/** In setup (onDone given) the step already has its title and hint, so the panel shows only its content. */
export function WhatsAppPanel({ onDone }: { onDone?: () => void } = {}) {
  const { t } = useI18n();
  const wa = useWhatsApp();
  const me = useMe();
  const canEdit = me.data?.user.role === 'owner' || me.data?.user.role === 'admin';

  if (wa.isError) return <ErrorState onRetry={() => wa.refetch()} />;
  if (!wa.data) return <Loading rows={5} />;
  const n = wa.data.number;
  const body = n?.own ? (
    <Connected c={wa.data} n={n} canEdit={canEdit} onDone={onDone} />
  ) : (
    <Connect c={wa.data} canEdit={canEdit} onDone={onDone} />
  );
  if (onDone) return <div className="wa-panel">{body}</div>;

  return (
    <section className="panel wa-panel" aria-labelledby="wa-title">
      <h2 className="panel-title" id="wa-title">
        <MessageCircle size={18} aria-hidden="true" />
        {t('wa.title')}
      </h2>
      {body}
    </section>
  );
}

// ------------------------------------------------------------------ connecting

type GuideStep = 'signin' | 'business' | 'number' | 'code' | 'finish';
const GUIDE: GuideStep[] = ['signin', 'business', 'number', 'code', 'finish'];

/**
 * Which guide step a Meta screen belongs to. Meta names its screens (current_step);
 * the names are matched by their words, so a new screen still lands on the right
 * step, and an unknown one on none.
 */
export function guideStepOf(step: string | null): GuideStep | null {
  if (!step) return null;
  if (/LOGIN|AUTH|FACEBOOK|FB_/.test(step)) return 'signin';
  if (/VERIF|OTP|CODE|QR|PIN/.test(step)) return 'code';
  if (/PHONE|NUMBER|PROFILE|DISPLAY_NAME/.test(step)) return 'number';
  if (/BUSINESS|WABA|PORTFOLIO|ACCOUNT|ASSET/.test(step)) return 'business';
  if (/PERMISSION|REVIEW|SUCCESS|FINISH|CONFIRM/.test(step)) return 'finish';
  return null;
}

function Connect({ c, canEdit, onDone }: { c: WhatsAppConnection; canEdit: boolean; onDone?: () => void }) {
  const { t, lang } = useI18n();
  const connect = useConnectWhatsApp();
  const recordStop = useRecordWhatsAppStop();
  const toast = useToast();
  const [app, setApp] = useState<boolean | null>(null);
  const [number, setNumber] = useState('');
  const [website, setWebsite] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const shared = c.number && !c.number.own ? c.number : null;
  const off = c.setup.mode === 'off';
  const numberBad = number.trim() !== '' && !saudiMobile(number);
  const stop = c.last_stop;
  const stuckAt = stop ? guideStepOf(stop.step) : null;
  const coex = app === true;

  const start = async () => {
    if (app === null || numberBad) return;
    setError(undefined);
    setBusy(true);
    try {
      const signup = await runEmbeddedSignup(c.setup, {
        coexistence: app,
        lang: lang === 'ar' ? 'ar' : 'en',
        prefill: prefillSetup(c.prefill, { number, website }),
      });
      await connect.mutateAsync(signup);
      toast(t('wa.done'));
    } catch (err) {
      if (err instanceof SignupStopped) {
        // Kept, so this screen shows help for that step and Talos's team can call.
        recordStop.mutate({ outcome: err.reason, step: err.step, message: err.reason === 'error' ? err.message : null });
        if (err.reason === 'error') setError(err.message);
      } else if (err instanceof ApiError && err.code === 'meta_failed') setError(err.message);
      else setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  };

  const company = c.prefill?.business.name ?? '';
  const callLink = c.setup.support_whatsapp
    ? `https://wa.me/${c.setup.support_whatsapp}?text=${encodeURIComponent(t('wa.call.text', { company }))}`
    : null;

  return (
    <div className="wa-connect">
      {!onDone && <p className="wa-lead">{t('wa.lead')}</p>}
      {shared && (
        <p className="callout">
          <span>
            {t('wa.sharedNow')} <bdi dir="ltr">{shared.display_phone}</bdi>
          </span>
        </p>
      )}
      {stop && canEdit && !off && (
        <div className="callout wa-stuck" role="status">
          <span>
            <strong>{stop.outcome === 'blocked' ? t('wa.stuck.blocked') : stuckAt ? t('wa.stuck.at', { step: t(`wa.guide.${stuckAt}` as MessageKey) }) : t('wa.stuck.closed')}</strong>{' '}
            {stop.outcome !== 'blocked' && stuckAt && t(`wa.stuck.${stuckAt}${coex && stuckAt === 'code' ? '.app' : ''}` as MessageKey)}
            {stop.outcome === 'error' && stop.message && (
              <>
                {' '}
                {t('wa.problem')} <bdi dir="auto">{stop.message}</bdi>
              </>
            )}
          </span>
        </div>
      )}
      {off ? (
        <p className="muted">{t('wa.off')}</p>
      ) : !canEdit ? (
        <p className="muted">{t('wa.ownerOnly')}</p>
      ) : (
        <>
          <fieldset className="choice choice-roles wa-choice">
            <legend>{t('wa.useApp')}</legend>
            {[true, false].map((v) => (
              <label key={String(v)} className="choice-item">
                <input type="radio" name="wa-app" checked={app === v} onChange={() => setApp(v)} />
                <span>
                  <strong>{t(v ? 'wa.app' : 'wa.api')}</strong>
                  <span className="choice-hint">{t(v ? 'wa.app.hint' : 'wa.api.hint')}</span>
                </span>
              </label>
            ))}
          </fieldset>

          {app === false && (
            <div className="wa-typed">
              <p className="field-hint">{t('wa.typed.why')}</p>
              <div className="form-row">
                <Field label={t('wa.typed.number')} hint={t('wa.typed.numberHint')} error={numberBad ? t('wa.typed.numberBad') : undefined}>
                  {(p) => <input {...p} dir="ltr" inputMode="tel" autoComplete="tel" value={number} onChange={(e) => setNumber(e.target.value)} />}
                </Field>
                <Field label={t('wa.typed.website')} hint={t('wa.typed.websiteHint')}>
                  {(p) => <input {...p} dir="ltr" inputMode="url" autoComplete="url" value={website} onChange={(e) => setWebsite(e.target.value)} />}
                </Field>
              </div>
            </div>
          )}

          {app !== null && (
            <div className="wa-guide">
              <h3>{t('wa.guide.title')}</h3>
              {/* The order Meta's window goes in. */}
              <ol>
                {GUIDE.map((g) => (
                  <li key={g} className={g === stuckAt ? 'is-stuck' : undefined} aria-current={g === stuckAt ? 'step' : undefined}>
                    <strong>{t(`wa.guide.${g}` as MessageKey)}</strong>
                    <span>{t(`wa.guide.${g}.${coex ? 'app' : 'api'}` as MessageKey)}</span>
                    {g === 'signin' && (
                      <a href="https://www.facebook.com/r.php" target="_blank" rel="noopener noreferrer">
                        {t('wa.guide.newAccount')}
                      </a>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          )}

          <FormError message={error} />
          <div className="form-actions">
            {callLink && (
              <a className="btn btn-quiet wa-call" href={callLink} target="_blank" rel="noopener noreferrer">
                {t('wa.call')}
              </a>
            )}
            {onDone && (
              <button type="button" className="btn btn-quiet" onClick={onDone}>
                {t('wa.continue')}
              </button>
            )}
            <button type="button" className="btn btn-primary" onClick={start} disabled={app === null || numberBad || busy} aria-busy={busy}>
              {busy ? t('wa.connecting') : stop ? t('wa.connectAgain') : t('wa.connect')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function Connected({ c, n, canEdit, onDone }: { c: WhatsAppConnection; n: Num; canEdit: boolean; onDone?: () => void }) {
  const { t, formatDate } = useI18n();
  const retry = useRetryWhatsApp();
  const disconnect = useDisconnectWhatsApp();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string>();
  const tp = c.templates;

  const steps: { key: string; state: 'done' | 'waiting' | 'refused'; text: string }[] = [
    { key: 'number', state: n.status === 'active' ? 'done' : n.status === 'connecting' ? 'waiting' : 'refused', text: t('wa.step.number') },
    { key: 'name', state: n.name_status === 'approved' ? 'done' : n.name_status === 'declined' ? 'refused' : 'waiting', text: t('wa.step.name') },
    {
      key: 'templates',
      state: tp.total > 0 && tp.approved === tp.total ? 'done' : tp.refused.length ? 'refused' : 'waiting',
      text: tp.total ? t('wa.step.templates', { approved: tp.approved, total: tp.total }) : t('wa.step.templatesNone'),
    },
  ];

  const onRetry = async () => {
    setError(undefined);
    try {
      await retry.mutateAsync();
      toast(t('wa.retried'));
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'meta_failed' ? err.message : errorText(err, t));
    }
  };
  const onDisconnect = async () => {
    try {
      await disconnect.mutateAsync();
      setAsking(false);
      toast(t('wa.disconnected'));
    } catch (err) {
      setAsking(false);
      setError(errorText(err, t));
    }
  };

  return (
    <div className="wa-connected">
      <dl className="details-list">
        <div><dt>{t('wa.number')}</dt><dd><bdi dir="ltr">{n.display_phone}</bdi></dd></div>
        <div>
          <dt>{t('wa.name')}</dt>
          <dd>
            <bdi>{n.display_name}</bdi>{' '}
            <Badge tone={NAME_TONE[n.name_status]} text={t(`wa.nameStatus.${n.name_status}` as MessageKey)} />
          </dd>
        </div>
        <div><dt>{t('wa.status')}</dt><dd><Badge tone={STATUS_TONE[n.status]} text={t(`wa.status.${n.status}` as MessageKey)} /></dd></div>
        <div>
          <dt>{t('wa.quality')}</dt>
          <dd><Badge tone={QUALITY_TONE[n.quality_rating ?? 'unknown'] ?? 'neutral'} text={t(`wa.quality.${n.quality_rating ?? 'unknown'}` as MessageKey)} /></dd>
        </div>
        <div><dt>{t('wa.appInUse')}</dt><dd>{t(n.coexistence ? 'wa.appInUse.yes' : 'wa.appInUse.no')}</dd></div>
        {n.connected_at && <div><dt>{t('wa.connectedOn')}</dt><dd>{formatDate(n.connected_at, { day: 'numeric', month: 'long', year: 'numeric' })}</dd></div>}
      </dl>

      {/* Meta's own words, often in English: kept in their own direction. */}
      {n.last_error && (
        <p className="callout">
          <span>
            {t('wa.problem')} <bdi dir="auto">{n.last_error}</bdi>
          </span>
        </p>
      )}

      <h3 className="wa-steps-title">{t('wa.before')}</h3>
      {/* A real sequence: the number first, then the name, then the messages. */}
      <ol className="wa-steps">
        {steps.map((s) => (
          <li key={s.key} className={`wa-step is-${s.state}`}>
            <span className="wa-step-icon" aria-hidden="true">
              {s.state === 'done' ? <CheckCircle2 size={20} /> : s.state === 'refused' ? <XCircle size={20} /> : <Clock3 size={20} />}
            </span>
            <span>{s.text}</span>
          </li>
        ))}
      </ol>

      {tp.refused.length > 0 && (
        <div className="wa-refused">
          <h3>{t('wa.refused')}</h3>
          <ul>
            {tp.refused.map((r) => (
              <li key={`${r.name}-${r.language}`}>
                <bdi dir="ltr">{r.name}</bdi> <span className="tag">{t(`lang.${r.language}` as MessageKey)}</span>
                {r.reason && <span className="muted"> <bdi dir="ltr">{r.reason}</bdi></span>}
              </li>
            ))}
          </ul>
          <p className="field-hint">{t('wa.refused.hint')}</p>
        </div>
      )}

      <FormError message={error} />
      {(canEdit || onDone) && (
        <div className="form-actions">
          {canEdit && (
            <button type="button" className="btn btn-quiet wa-disconnect" onClick={() => setAsking(true)}>
              {t('wa.disconnect')}
            </button>
          )}
          {canEdit && n.status === 'connecting' && (
            <button type="button" className="btn btn-primary" onClick={onRetry} disabled={retry.isPending} aria-busy={retry.isPending}>
              {t('wa.retry')}
            </button>
          )}
          {onDone && n.status === 'active' && (
            <button type="button" className="btn btn-primary" onClick={onDone}>
              {t('wa.continue')}
            </button>
          )}
        </div>
      )}

      <Dialog
        open={asking}
        onClose={() => setAsking(false)}
        title={t('wa.disconnect.title')}
        footer={
          <>
            <button type="button" className="btn btn-quiet" onClick={() => setAsking(false)}>{t('common.cancel')}</button>
            <button type="button" className="btn btn-danger" onClick={onDisconnect} disabled={disconnect.isPending}>
              {t('wa.disconnect.confirm')}
            </button>
          </>
        }
      >
        <p>{t('wa.disconnect.body')}</p>
      </Dialog>
    </div>
  );
}

function Badge({ tone, text }: { tone: string; text: string }) {
  return (
    <span className={`badge badge-${tone}`}>
      <span className="badge-dot" aria-hidden="true" />
      {text}
    </span>
  );
}
