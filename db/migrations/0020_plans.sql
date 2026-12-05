-- =====================================================================
-- 0020: Plans in the product (step 7.7)
--
-- The website sells three plans (Follow-up, Legal, Najiz), each for up to
-- 250 debtors, monthly or yearly; a company with more asks Talos for its
-- price (Sal, 25 November 2026). Until now the product treated every company
-- the same. This adds:
--
-- 1. On app.clients:
--      debtor_limit         how many active debtors the plan covers (250;
--                           Talos sets more for a company with its own price)
--      custom_monthly,      that company's own price, listed the same way as
--      custom_yearly        the prices file (tax included or not). Both or none.
--      next_plan,           a change chosen during a paid period, made when the
--      next_billing_period  period ends. Both or none.
--    Only the system changes these and the plan (the billing guard of 0011 is
--    replaced to cover them): the API changes a plan as 'system', with the
--    person who asked, after checking what it may do.
-- 2. A charge reason 'upgrade': moving to a bigger plan during a paid period,
--    for the rest of that period only.
-- 3. app.active_debtors(): debtors who are not closed and still have a debt
--    being followed (not paid, written off or closed).
-- 4. A check when debts are added (by hand, by import, by anything): a debtor
--    who becomes active must fit in the plan. A company above its limit keeps
--    following its debtors; it only cannot add new ones. The error code is
--    TLLIM, with the limit and the count in its detail.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Plan details on app.clients
-- ---------------------------------------------------------------------

ALTER TABLE app.clients
  ADD COLUMN debtor_limit int NOT NULL DEFAULT 250 CHECK (debtor_limit > 0),
  ADD COLUMN custom_monthly numeric(12,2) CHECK (custom_monthly > 0),
  ADD COLUMN custom_yearly numeric(12,2) CHECK (custom_yearly > 0),
  ADD COLUMN next_plan text CHECK (next_plan IN ('follow_up', 'legal', 'najiz')),
  ADD COLUMN next_billing_period text CHECK (next_billing_period IN ('monthly', 'yearly')),
  ADD CONSTRAINT clients_custom_price_both CHECK ((custom_monthly IS NULL) = (custom_yearly IS NULL)),
  ADD CONSTRAINT clients_next_plan_both CHECK ((next_plan IS NULL) = (next_billing_period IS NULL));

-- The guard of 0011, now also over the plan and its details.
CREATE OR REPLACE FUNCTION app.clients_billing_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.billing_status, NEW.billing_period, NEW.trial_ends_at, NEW.founding_member, NEW.paid_until,
      NEW.next_charge_at, NEW.cancelled_at, NEW.trial_notice_at, NEW.trial_ended_notice_at, NEW.renewal_notice_for,
      NEW.plan, NEW.debtor_limit, NEW.custom_monthly, NEW.custom_yearly, NEW.next_plan, NEW.next_billing_period)
     IS DISTINCT FROM
     (OLD.billing_status, OLD.billing_period, OLD.trial_ends_at, OLD.founding_member, OLD.paid_until,
      OLD.next_charge_at, OLD.cancelled_at, OLD.trial_notice_at, OLD.trial_ended_notice_at, OLD.renewal_notice_for,
      OLD.plan, OLD.debtor_limit, OLD.custom_monthly, OLD.custom_yearly, OLD.next_plan, OLD.next_billing_period)
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
     AND pg_has_role(current_user, 'talos_app', 'MEMBER')
     AND coalesce(current_setting('app.actor_type', true), '') <> 'system'
  THEN
    RAISE EXCEPTION 'billing details are changed only by the system' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------
-- 2. Upgrade charges
-- ---------------------------------------------------------------------

ALTER TABLE app.billing_charges DROP CONSTRAINT billing_charges_reason_check;
ALTER TABLE app.billing_charges
  ADD CONSTRAINT billing_charges_reason_check CHECK (reason IN ('trial_end', 'renewal', 'retry', 'pay_now', 'upgrade'));

-- ---------------------------------------------------------------------
-- 3. Active debtors
-- ---------------------------------------------------------------------

-- The debt statuses still being followed (everything but paid, written off and closed).
CREATE FUNCTION app.debt_is_active(p_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_status NOT IN ('paid', 'written_off', 'closed')
$$;

-- Runs as the caller, so RLS keeps it to the caller's own company.
CREATE FUNCTION app.active_debtors() RETURNS int
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*)::int FROM app.debtors d
   WHERE d.client_id = app.current_client_id() AND d.status <> 'closed'
     AND EXISTS (SELECT 1 FROM app.debts t WHERE t.debtor_id = d.id AND app.debt_is_active(t.status))
$$;

GRANT EXECUTE ON FUNCTION app.debt_is_active(text), app.active_debtors() TO talos_app, talos_worker;

-- ---------------------------------------------------------------------
-- 4. New debts must fit in the plan
-- ---------------------------------------------------------------------

-- After each statement that adds debts: the debtors those debts made active
-- (none of their other debts was active) must fit within the limit.
CREATE FUNCTION app.debts_within_plan() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r record;
  v_new int;
  v_count int;
  v_limit int;
BEGIN
  FOR r IN SELECT DISTINCT client_id FROM new_debts LOOP
    SELECT count(DISTINCT n.debtor_id) INTO v_new
      FROM new_debts n JOIN app.debtors d ON d.id = n.debtor_id
     WHERE n.client_id = r.client_id AND app.debt_is_active(n.status) AND d.status <> 'closed'
       AND NOT EXISTS (SELECT 1 FROM app.debts t
                        WHERE t.debtor_id = n.debtor_id AND app.debt_is_active(t.status)
                          AND t.id NOT IN (SELECT id FROM new_debts));
    CONTINUE WHEN v_new = 0;
    SELECT debtor_limit INTO v_limit FROM app.clients WHERE id = r.client_id;
    SELECT count(*) INTO v_count FROM app.debtors d
     WHERE d.client_id = r.client_id AND d.status <> 'closed'
       AND EXISTS (SELECT 1 FROM app.debts t WHERE t.debtor_id = d.id AND app.debt_is_active(t.status));
    IF v_count > v_limit THEN
      RAISE EXCEPTION 'debtor_limit: the plan covers % active debtors', v_limit
        USING ERRCODE = 'TLLIM', DETAIL = json_build_object('limit', v_limit, 'count', v_count, 'adding', v_new)::text;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER debts_within_plan AFTER INSERT ON app.debts
  REFERENCING NEW TABLE AS new_debts
  FOR EACH STATEMENT EXECUTE FUNCTION app.debts_within_plan();
