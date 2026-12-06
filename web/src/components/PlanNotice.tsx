import { Lock } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useMe } from '../api/hooks';
import { useI18n } from '../i18n';

/**
 * Says that something on this page is part of a bigger plan (7.7), with the
 * way to change plan for the owner and admins. The API refuses it too.
 */
export function PlanNotice({ needed }: { needed: 'legal' | 'najiz' }) {
  const { t } = useI18n();
  const me = useMe();
  const role = me.data?.user.role;
  const canChange = role === 'owner' || role === 'admin';
  return (
    <p className="callout plan-notice">
      <Lock size={16} aria-hidden="true" />
      <span>
        {t(needed === 'legal' ? 'plan.needed.legal' : 'plan.needed.najiz')}{' '}
        {canChange ? <Link to="/settings/billing">{t('plan.needed.see')}</Link> : t('plan.needed.ask')}
      </span>
    </p>
  );
}
