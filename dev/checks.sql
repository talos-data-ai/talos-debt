-- =====================================================================
-- Safety checks for the database rules. Run after dev/seed.sql:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f dev/checks.sql
-- Everything runs in one transaction and is rolled back at the end,
-- so the seed data is left unchanged. Any failed check stops the run
-- with an error naming the check.
-- =====================================================================

\set QUIET on
BEGIN;

-- A second fake client, used to prove one client can never see another's data.
INSERT INTO app.clients (id, legal_name, cr_number, owner_name, owner_phone, owner_email, status)
VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Other Demo Client', '0000000002',
        'Other Owner', '+966500000200', 'other@demo.example', 'active');
INSERT INTO app.debtors (client_id, ref_code, id_type, id_number, full_name)
VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'D-OTHER-1', 'iqama', '2999999999', 'Other Client Debtor');

-- ---------------------------------------------------------------------
-- 1. Tenant isolation (Row Level Security) as the API role
-- ---------------------------------------------------------------------
SET LOCAL ROLE talos_app;
SET LOCAL app.client_id = '11111111-1111-4111-8111-111111111111';

DO $$
BEGIN
  ASSERT (SELECT count(*) FROM app.debtors) = 5,
    'CHECK 1a FAILED: client should see exactly its own 5 debtors';
  ASSERT NOT EXISTS (SELECT 1 FROM app.debtors WHERE full_name = 'Other Client Debtor'),
    'CHECK 1b FAILED: client can see another client''s debtor';
  ASSERT (SELECT count(*) FROM app.clients) = 1,
    'CHECK 1c FAILED: client should see only its own client row';
  RAISE NOTICE 'PASS 1: a client only sees its own data';
END $$;

-- Writing a row for another client must be refused.
DO $$
BEGIN
  BEGIN
    INSERT INTO app.debtors (client_id, ref_code, id_type, id_number, full_name)
    VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'D-HACK', 'iqama', '2888888888', 'Should Fail');
    RAISE EXCEPTION 'CHECK 2 FAILED: inserted a row for another client';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS 2: writing another client''s data is refused';
  END;
END $$;

-- With no client set, nothing is visible.
SET LOCAL app.client_id = '';
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM app.debts) = 0,
    'CHECK 3 FAILED: data visible with no client set';
  RAISE NOTICE 'PASS 3: no client set means no data';
END $$;

-- Back to the demo client for the remaining checks.
SET LOCAL app.client_id = '11111111-1111-4111-8111-111111111111';

-- ---------------------------------------------------------------------
-- 4. A payment cannot be approved without a reviewer
-- ---------------------------------------------------------------------
DO $$
BEGIN
  BEGIN
    UPDATE app.payments SET status = 'approved'
     WHERE debt_id = '66666666-6666-4666-8666-000000000003' AND status = 'pending_approval';
    RAISE EXCEPTION 'CHECK 4 FAILED: payment approved without a reviewer';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'PASS 4: approval requires a reviewer';
  END;
END $$;

-- ---------------------------------------------------------------------
-- 5. Approving a partial payment reduces the balance (Rahim, 2100 - 1000)
-- ---------------------------------------------------------------------
SET LOCAL app.user_id = '22222222-2222-4222-8222-000000000002';
UPDATE app.payments
   SET status = 'approved', reviewed_by = '22222222-2222-4222-8222-000000000002', reviewed_at = now()
 WHERE debt_id = '66666666-6666-4666-8666-000000000003' AND status = 'pending_approval';
DO $$
BEGIN
  ASSERT (SELECT amount_outstanding FROM app.debts WHERE id = '66666666-6666-4666-8666-000000000003') = 1100.00,
    'CHECK 5a FAILED: balance should be 1100.00 after approving 1000.00';
  ASSERT (SELECT status FROM app.debts WHERE id = '66666666-6666-4666-8666-000000000003') = 'partly_paid',
    'CHECK 5b FAILED: debt should be partly_paid';
  RAISE NOTICE 'PASS 5: approved payment reduces the balance';
END $$;

-- ---------------------------------------------------------------------
-- 6. Paying the rest marks the debt paid and cancels pending reminders
-- ---------------------------------------------------------------------
INSERT INTO app.payments (client_id, debt_id, amount, method, status, reviewed_by, reviewed_at)
VALUES ('11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-000000000003', 1100.00,
        'bank_transfer', 'approved', '22222222-2222-4222-8222-000000000002', now());
DO $$
BEGIN
  ASSERT (SELECT status FROM app.debts WHERE id = '66666666-6666-4666-8666-000000000003') = 'paid',
    'CHECK 6a FAILED: debt should be paid';
  ASSERT (SELECT amount_outstanding FROM app.debts WHERE id = '66666666-6666-4666-8666-000000000003') = 0,
    'CHECK 6b FAILED: balance should be zero';
  ASSERT NOT EXISTS (SELECT 1 FROM app.follow_up_tasks
                      WHERE debt_id = '66666666-6666-4666-8666-000000000003' AND status = 'pending'),
    'CHECK 6c FAILED: reminders still pending for a paid debt';
  RAISE NOTICE 'PASS 6: paid debt stops its reminders';
END $$;

-- ---------------------------------------------------------------------
-- 7. A new dispute pauses the debt and cancels pending reminders (Imran)
-- ---------------------------------------------------------------------
INSERT INTO app.disputes (client_id, debt_id, reason)
VALUES ('11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-000000000001', 'Check: debtor disputes');
DO $$
BEGIN
  ASSERT (SELECT status FROM app.debts WHERE id = '66666666-6666-4666-8666-000000000001') = 'disputed',
    'CHECK 7a FAILED: debt should be disputed';
  ASSERT NOT EXISTS (SELECT 1 FROM app.follow_up_tasks
                      WHERE debt_id = '66666666-6666-4666-8666-000000000001' AND status = 'pending'),
    'CHECK 7b FAILED: reminders still pending for a disputed debt';
  RAISE NOTICE 'PASS 7: dispute stops reminders';
END $$;

-- ---------------------------------------------------------------------
-- 8. Every change is logged, and the log cannot be edited or deleted
-- ---------------------------------------------------------------------
DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM audit.activity_log
                  WHERE action = 'payments.update' AND actor_type = 'user'
                    AND actor_id = '22222222-2222-4222-8222-000000000002'),
    'CHECK 8a FAILED: payment approval was not logged with the reviewer';
  BEGIN
    DELETE FROM audit.activity_log;
    RAISE EXCEPTION 'CHECK 8b FAILED: audit log rows were deleted';
  EXCEPTION WHEN insufficient_privilege OR raise_exception THEN
    IF SQLERRM LIKE 'CHECK 8b FAILED%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'PASS 8: changes are logged and the log is protected';
END $$;

-- ---------------------------------------------------------------------
-- 9. A legal case cannot move forward without human approval
-- ---------------------------------------------------------------------
DO $$
BEGIN
  BEGIN
    INSERT INTO app.legal_cases (client_id, debt_id, amount_claimed, status)
    VALUES ('11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-000000000005', 1000.00, 'submitted');
    RAISE EXCEPTION 'CHECK 9 FAILED: legal case submitted without approval';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'PASS 9: legal case needs approval first';
  END;
END $$;

-- ---------------------------------------------------------------------
-- 10. The API role cannot read raw webhooks or change reference data
-- ---------------------------------------------------------------------
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM app.webhook_events LIMIT 1;
    RAISE EXCEPTION 'CHECK 10a FAILED: API role can read raw webhooks';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE app.instrument_types SET directly_enforceable = false WHERE code = 'cheque';
    RAISE EXCEPTION 'CHECK 10b FAILED: API role changed instrument types';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'PASS 10: API role is limited correctly';
END $$;

-- ---------------------------------------------------------------------
-- 11. Inbound WhatsApp messages open the 24-hour reply window
-- ---------------------------------------------------------------------
DO $$
BEGIN
  -- Fahad replied 1 day ago in the seed, so his window is closed.
  ASSERT NOT app.whatsapp_window_open('44444444-4444-4444-8444-000000000003'),
    'CHECK 11a FAILED: window should be closed after more than 24 hours';
  INSERT INTO app.messages (client_id, debtor_id, debt_id, phone_id, channel, direction, body, status)
  VALUES ('11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-000000000002',
          '66666666-6666-4666-8666-000000000002', '44444444-4444-4444-8444-000000000003',
          'whatsapp', 'inbound', 'Check: new message', 'received');
  ASSERT app.whatsapp_window_open('44444444-4444-4444-8444-000000000003'),
    'CHECK 11b FAILED: window should open after a new inbound message';
  -- Rahim replied 6 hours ago in the seed (filled from history).
  ASSERT app.whatsapp_window_open('44444444-4444-4444-8444-000000000004'),
    'CHECK 11c FAILED: window should be open for a reply 6 hours ago';
  RAISE NOTICE 'PASS 11: inbound messages open the 24-hour window';
END $$;

-- ---------------------------------------------------------------------
-- 12. Reference numbers are per client, in order, and skip used ones
-- ---------------------------------------------------------------------
SET LOCAL app.client_id = '11111111-1111-4111-8111-111111111111';
DO $$
DECLARE v_year text := to_char(now() AT TIME ZONE 'Asia/Riyadh', 'YYYY');
BEGIN
  -- The seed has D-000001 to D-000005.
  ASSERT app.next_ref('debtor') = 'D-000006', 'CHECK 12a FAILED: first debtor reference should follow the seed';
  ASSERT app.next_ref('debtor') = 'D-000007', 'CHECK 12b FAILED: references should go up by one';
  INSERT INTO app.debtors (client_id, ref_code, id_type, id_number, full_name)
  VALUES ('11111111-1111-4111-8111-111111111111', 'D-000008', 'iqama', '2000000099', 'Typed By Hand');
  ASSERT app.next_ref('debtor') = 'D-000009', 'CHECK 12c FAILED: a reference typed by hand should be skipped';
  -- The seed debts are DBT-2026-0001 to 0005.
  ASSERT app.next_ref('debt') = 'DBT-' || v_year || '-' || CASE WHEN v_year = '2026' THEN '0006' ELSE '0001' END,
    'CHECK 12d FAILED: debt references should follow the seed for the year';
  PERFORM set_config('app.client_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
  ASSERT app.next_ref('debtor') = 'D-000001', 'CHECK 12e FAILED: each client should have its own numbering';
  PERFORM set_config('app.client_id', '11111111-1111-4111-8111-111111111111', true);
  RAISE NOTICE 'PASS 12: reference numbers are per client and never repeat';
END $$;

-- ---------------------------------------------------------------------
-- 13. One instrument record per debtor, type and reference number
-- ---------------------------------------------------------------------
DO $$
BEGIN
  INSERT INTO app.instruments (client_id, debtor_id, type_code, reference_number)
  VALUES ('11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-000000000002',
          'nafith_promissory_note', 'NF-123 456');
  BEGIN
    INSERT INTO app.instruments (client_id, debtor_id, type_code, reference_number)
    VALUES ('11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-000000000002',
            'nafith_promissory_note', 'nf-123456');
    RAISE EXCEPTION 'CHECK 13 FAILED: the same note was stored twice';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'PASS 13: a note that backs several debts is stored once';
  END;
END $$;

-- ---------------------------------------------------------------------
-- 14. Najiz filing data (0008)
-- ---------------------------------------------------------------------
DO $$
DECLARE v_case uuid;
BEGIN
  -- The owner ID type must match the number (national ID starts with 1, iqama with 2).
  BEGIN
    UPDATE app.clients SET owner_id_type = 'iqama', owner_id_number = '1000000100'
     WHERE id = '11111111-1111-4111-8111-111111111111';
    RAISE EXCEPTION 'CHECK 14a FAILED: an iqama type with a national ID number was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE app.clients SET unified_number = '4030000000' WHERE id = '11111111-1111-4111-8111-111111111111';
    RAISE EXCEPTION 'CHECK 14b FAILED: a unified number not starting with 7 was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- One open Najiz request per note: the seed note NAFITH-DEMO-0001 backs Imran's debt.
  INSERT INTO app.legal_cases (client_id, debt_id, instrument_id, amount_claimed)
  VALUES ('11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-000000000001',
          '55555555-5555-4555-8555-000000000001', 3450.00)
  RETURNING id INTO v_case;
  BEGIN
    INSERT INTO app.debts (id, client_id, debtor_id, instrument_id, ref_code, amount_original, reason)
    VALUES ('66666666-6666-4666-8666-0000000000aa', '11111111-1111-4111-8111-111111111111',
            '33333333-3333-4333-8333-000000000001', '55555555-5555-4555-8555-000000000001',
            'DBT-CHECK-14', 100.00, 'Check 14');
    INSERT INTO app.legal_cases (client_id, debt_id, instrument_id, amount_claimed)
    VALUES ('11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-0000000000aa',
            '55555555-5555-4555-8555-000000000001', 100.00);
    RAISE EXCEPTION 'CHECK 14c FAILED: one note was used for two open requests';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- A request number only after submitting.
  BEGIN
    UPDATE app.legal_cases SET najiz_request_number = '401014800000001' WHERE id = v_case;
    RAISE EXCEPTION 'CHECK 14d FAILED: a request number was saved before submitting';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Status history: staff entries name the staff member, and the history cannot be changed.
  BEGIN
    INSERT INTO app.legal_case_events (client_id, legal_case_id, status, source)
    VALUES ('11111111-1111-4111-8111-111111111111', v_case, 'ready', 'staff');
    RAISE EXCEPTION 'CHECK 14e FAILED: a staff history entry without the staff member was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO app.legal_case_events (client_id, legal_case_id, status, source, recorded_by)
  VALUES ('11111111-1111-4111-8111-111111111111', v_case, 'ready', 'staff', '22222222-2222-4222-8222-000000000002');
  BEGIN
    UPDATE app.legal_case_events SET note = 'changed' WHERE legal_case_id = v_case;
    RAISE EXCEPTION 'CHECK 14f FAILED: status history was changed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- The other client cannot see this history.
  PERFORM set_config('app.client_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
  ASSERT (SELECT count(*) FROM app.legal_case_events) = 0,
    'CHECK 14g FAILED: another client can see the status history';
  PERFORM set_config('app.client_id', '11111111-1111-4111-8111-111111111111', true);

  RAISE NOTICE 'PASS 14: Najiz filing data follows its rules';
END $$;

-- ---------------------------------------------------------------------
-- 15. Sign-up and onboarding (0010)
-- ---------------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM auth.sign_up('New Owner', '+966500000300', 'new@demo.example', 'scrypt$x',
                                    'New Demo Company', '0000000003', 'najiz', 'yearly', '2026-11-25', 14, 10);
  ASSERT r.trial_ends_at > now() + interval '13 days', 'CHECK 15a FAILED: the trial is not 14 days';
  ASSERT r.founding_member, 'CHECK 15b FAILED: an early company is not a founding member';

  -- The new company starts in onboarding: nothing may be sent, and every needed step is missing.
  PERFORM set_config('app.client_id', r.client_id::text, true);
  ASSERT app.client_messaging_block(r.client_id) = 'setup_not_finished',
    'CHECK 15c FAILED: a company still setting up could message debtors';
  ASSERT app.setup_missing(r.client_id) = ARRAY['company', 'owner', 'authorization'],
    'CHECK 15d FAILED: the missing setup steps are wrong';
  ASSERT (SELECT role FROM app.users WHERE id = r.user_id) = 'owner', 'CHECK 15e FAILED: the person who signed up is not the owner';
  ASSERT EXISTS (SELECT 1 FROM app.follow_up_rules WHERE client_id = r.client_id), 'CHECK 15f FAILED: no follow-up rules';

  -- The same company or the same email cannot sign up twice.
  BEGIN
    PERFORM auth.sign_up('X', '+966500000301', 'x@demo.example', 'scrypt$x', 'X', '0000000003', 'legal', 'monthly', 'v', 14, 0);
    RAISE EXCEPTION 'CHECK 15g FAILED: a company signed up twice';
  EXCEPTION WHEN SQLSTATE 'TL001' THEN NULL;
  END;
  BEGIN
    PERFORM auth.sign_up('X', '+966500000301', 'NEW@demo.example', 'scrypt$x', 'X', '0000000004', 'legal', 'monthly', 'v', 14, 0);
    RAISE EXCEPTION 'CHECK 15h FAILED: an email was used twice';
  EXCEPTION WHEN SQLSTATE 'TL002' THEN NULL;
  END;

  -- Once active: a trial that ended or a failed payment stops messages at once.
  -- Only the system changes billing details (0011).
  PERFORM set_config('app.actor_type', 'system', true);
  UPDATE app.clients SET status = 'active', authorization_signed_at = now(), trial_ends_at = now() - interval '1 minute',
                         founding_member = false
   WHERE id = r.client_id;
  ASSERT app.client_messaging_block(r.client_id) = 'trial_ended', 'CHECK 15i FAILED: an ended trial could still message';
  UPDATE app.clients SET billing_status = 'unpaid' WHERE id = r.client_id;
  ASSERT app.client_messaging_block(r.client_id) = 'payment_needed', 'CHECK 15j FAILED: an unpaid company could still message';
  UPDATE app.clients SET billing_status = 'active' WHERE id = r.client_id;
  ASSERT app.client_messaging_block(r.client_id) IS NULL, 'CHECK 15k FAILED: a paying company was blocked';

  RAISE NOTICE 'PASS 15: sign-up and onboarding follow their rules';
END $$;

-- ---------------------------------------------------------------------
-- 16. Subscription payments (0011)
-- ---------------------------------------------------------------------
DO $$
DECLARE c uuid := '11111111-1111-4111-8111-111111111111';
        u uuid;
        card uuid;
BEGIN
  PERFORM set_config('app.client_id', c::text, true);
  SELECT id INTO u FROM app.users WHERE role = 'owner' LIMIT 1;

  -- Staff cannot change the billing state; the system can. Staff may cancel.
  PERFORM set_config('app.actor_type', 'user', true);
  BEGIN
    UPDATE app.clients SET billing_status = 'active', paid_until = now() + interval '1 year' WHERE id = c;
    RAISE EXCEPTION 'CHECK 16a FAILED: staff changed the billing state';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE app.clients SET cancel_at_period_end = true WHERE id = c;
  PERFORM set_config('app.actor_type', 'system', true);

  -- The founding members' free month: a trial that ended a minute ago still runs for them.
  UPDATE app.clients SET billing_status = 'trial', trial_ends_at = now() - interval '1 minute',
                         founding_member = true, cancel_at_period_end = false WHERE id = c;
  ASSERT app.client_messaging_block(c) IS NULL, 'CHECK 16b FAILED: a founding member lost the free month';
  UPDATE app.clients SET founding_member = false WHERE id = c;
  ASSERT app.client_messaging_block(c) = 'trial_ended', 'CHECK 16c FAILED: an ended trial could still message';

  -- A cancelled subscription stops when the paid period ends.
  UPDATE app.clients SET billing_status = 'active', paid_until = now() - interval '1 minute', cancel_at_period_end = true WHERE id = c;
  ASSERT app.client_messaging_block(c) = 'subscription_ended', 'CHECK 16d FAILED: a cancelled subscription kept running';
  UPDATE app.clients SET billing_status = 'cancelled', cancelled_at = now() WHERE id = c;
  ASSERT app.client_messaging_block(c) = 'subscription_ended', 'CHECK 16e FAILED: a cancelled company could message';
  BEGIN
    UPDATE app.clients SET billing_status = 'active' WHERE id = c;
    RAISE EXCEPTION 'CHECK 16f FAILED: cancelled_at stayed on an active subscription';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE app.clients SET billing_status = 'active', cancelled_at = NULL, cancel_at_period_end = false,
                         paid_until = now() + interval '1 month' WHERE id = c;
  ASSERT app.client_messaging_block(c) IS NULL, 'CHECK 16g FAILED: a paying company was blocked';

  -- One active card and one charge in progress per company.
  INSERT INTO app.billing_cards (client_id, gateway, token, status, brand, last_four, activated_at, added_by)
  VALUES (c, 'fake', 'token_check_one', 'active', 'mada', '1010', now(), u) RETURNING id INTO card;
  BEGIN
    INSERT INTO app.billing_cards (client_id, gateway, token, status, brand, last_four, activated_at, added_by)
    VALUES (c, 'fake', 'token_check_two', 'active', 'visa', '1111', now(), u);
    RAISE EXCEPTION 'CHECK 16h FAILED: two active cards';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  INSERT INTO app.billing_charges (client_id, card_id, reason, plan, billing_period, amount, vat_amount, period_start, period_end)
  VALUES (c, card, 'renewal', 'legal', 'monthly', 115, 15, now(), now() + interval '1 month');
  BEGIN
    INSERT INTO app.billing_charges (client_id, card_id, reason, plan, billing_period, amount, vat_amount, period_start, period_end)
    VALUES (c, card, 'pay_now', 'legal', 'monthly', 115, 15, now(), now() + interval '1 month');
    RAISE EXCEPTION 'CHECK 16i FAILED: two charges at once';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE app.billing_charges SET status = 'paid', finished_at = now() WHERE client_id = c;
    RAISE EXCEPTION 'CHECK 16j FAILED: a charge was paid with no payment id from the provider';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Another company sees none of it.
  PERFORM set_config('app.client_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
  ASSERT (SELECT count(*) FROM app.billing_cards) = 0, 'CHECK 16k FAILED: another company can see a card';
  ASSERT (SELECT count(*) FROM app.billing_charges) = 0, 'CHECK 16l FAILED: another company can see a charge';
  PERFORM set_config('app.client_id', c::text, true);

  RAISE NOTICE 'PASS 16: subscription payments follow their rules';
END $$;

-- ---------------------------------------------------------------------
-- 17. Tax invoices (0012)
-- ---------------------------------------------------------------------
DO $$
DECLARE c uuid := '11111111-1111-4111-8111-111111111111';
        card uuid;
        ch uuid;
        n record;
        inv uuid := gen_random_uuid();
        h text := 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
BEGIN
  PERFORM set_config('app.client_id', c::text, true);
  PERFORM set_config('app.actor_type', 'system', true);
  SELECT id INTO card FROM app.billing_cards WHERE status = 'active' LIMIT 1;
  INSERT INTO app.billing_charges (client_id, card_id, reason, plan, billing_period, amount, vat_amount, period_start, period_end,
                                   status, gateway_payment_id, finished_at)
  VALUES (c, card, 'pay_now', 'legal', 'monthly', 115, 15, now(), now() + interval '1 month', 'paid', 'pay_check_17', now())
  RETURNING id INTO ch;

  -- The API cannot read or change the chain itself, only take the next link.
  BEGIN
    PERFORM 1 FROM app.invoice_chain;
    RAISE EXCEPTION 'CHECK 17a FAILED: the API can read the invoice chain';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT * INTO n FROM app.invoice_chain_next();
  ASSERT n.icv = 1 AND n.pih = 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==',
    'CHECK 17b FAILED: the chain does not start at 1 with the hash of "0"';
  BEGIN
    PERFORM app.invoice_chain_save(5, h);
    RAISE EXCEPTION 'CHECK 17c FAILED: the chain skipped a number';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  INSERT INTO app.invoices (id, client_id, kind, number, icv, pih, invoice_hash, charge_id, issued_at, supply_start, supply_end,
                            net_amount, vat_amount, total_amount, buyer, xml, zatca_mode, status)
  VALUES (inv, c, 'invoice', 'CHK-000001', n.icv, n.pih, h, ch, now(), current_date, current_date + 30,
          100, 15, 115, '{}', '<Invoice/>', 'fake', 'pending');
  PERFORM app.invoice_chain_save(n.icv, h);
  ASSERT (SELECT icv FROM app.invoice_chain_next()) = 2, 'CHECK 17d FAILED: the chain did not move on';

  -- One invoice per paid charge.
  BEGIN
    INSERT INTO app.invoices (id, client_id, kind, number, icv, pih, invoice_hash, charge_id, issued_at, supply_start, supply_end,
                              net_amount, vat_amount, total_amount, buyer, xml, zatca_mode, status)
    VALUES (gen_random_uuid(), c, 'invoice', 'CHK-000002', 2, h, h, ch, now(), current_date, current_date + 30,
            100, 15, 115, '{}', '<Invoice/>', 'fake', 'pending');
    RAISE EXCEPTION 'CHECK 17e FAILED: two invoices for one payment';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  -- The totals must add up.
  BEGIN
    INSERT INTO app.invoices (id, client_id, kind, number, icv, pih, invoice_hash, issued_at, supply_start, supply_end,
                              net_amount, vat_amount, total_amount, buyer, xml, zatca_mode, status)
    VALUES (gen_random_uuid(), c, 'invoice', 'CHK-000003', 3, h, h, now(), current_date, current_date,
            100, 15, 116, '{}', '<Invoice/>', 'fake', 'pending');
    RAISE EXCEPTION 'CHECK 17f FAILED: a total that is not net plus VAT';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- What was issued never changes, and only the system adds ZATCA's answer.
  BEGIN
    UPDATE app.invoices SET total_amount = 230, net_amount = 200, vat_amount = 30 WHERE id = inv;
    RAISE EXCEPTION 'CHECK 17g FAILED: an issued invoice was changed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('app.actor_type', 'user', true);
  BEGIN
    UPDATE app.invoices SET status = 'cleared', cleared_xml = '<Invoice/>', cleared_at = now() WHERE id = inv;
    RAISE EXCEPTION 'CHECK 17h FAILED: staff marked an invoice cleared';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('app.actor_type', 'system', true);
  UPDATE app.invoices SET status = 'cleared', cleared_xml = '<Invoice/>', cleared_at = now() WHERE id = inv;
  BEGIN
    UPDATE app.invoices SET status = 'rejected' WHERE id = inv;
    RAISE EXCEPTION 'CHECK 17i FAILED: a cleared invoice changed state';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM app.invoices WHERE id = inv;
    RAISE EXCEPTION 'CHECK 17j FAILED: an invoice was deleted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- A national address must look like one.
  BEGIN
    UPDATE app.clients SET address_building = '12', address_postal = '1234' WHERE id = c;
    RAISE EXCEPTION 'CHECK 17k FAILED: a badly formed national address was saved';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Another company sees none of it.
  PERFORM set_config('app.client_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
  ASSERT (SELECT count(*) FROM app.invoices) = 0, 'CHECK 17l FAILED: another company can see an invoice';
  PERFORM set_config('app.client_id', c::text, true);

  RAISE NOTICE 'PASS 17: tax invoices follow their rules';
END $$;

-- ---------------------------------------------------------------------
-- 18. Each company's own WhatsApp number (0013)
-- ---------------------------------------------------------------------
DO $$
DECLARE c uuid := '11111111-1111-4111-8111-111111111111';
        o uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        n1 uuid;
        n2 uuid;
        s record;
BEGIN
  PERFORM set_config('app.client_id', c::text, true);
  PERFORM set_config('app.actor_type', 'user', true);

  -- The API can never read or write the tokens directly, nor add a number itself.
  BEGIN
    PERFORM 1 FROM app.sender_secrets;
    RAISE EXCEPTION 'CHECK 18a FAILED: the API can read WhatsApp tokens';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO app.sender_numbers (phone_number_id, waba_id, display_phone, display_name, client_id, is_shared)
    VALUES ('CHK_DIRECT', 'W', '+966500000999', 'x', c, false);
    RAISE EXCEPTION 'CHECK 18b FAILED: the API added a number without the function';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  n1 := app.save_whatsapp_number('CHK_WABA', 'CHK_PHONE_1', '+966500000901', 'Nokhba', 'pending', false,
                                 'active', NULL, '\x01'::bytea, '\x02'::bytea);
  ASSERT (SELECT sender_number_id FROM app.clients WHERE id = c) = n1, 'CHECK 18c FAILED: the company does not use its new number';
  SELECT * INTO s FROM app.whatsapp_secret(n1);
  ASSERT s.token_enc = '\x01'::bytea AND s.pin_enc = '\x02'::bytea, 'CHECK 18d FAILED: the token was not kept';
  ASSERT app.client_messaging_block(c) IS NULL, 'CHECK 18e FAILED: a working number still blocks messages';

  -- Trying again without a token keeps the token.
  PERFORM app.save_whatsapp_number('CHK_WABA', 'CHK_PHONE_1', '+966500000901', 'Nokhba', 'approved', false,
                                   'active', NULL, NULL, NULL);
  ASSERT (SELECT token_enc FROM app.whatsapp_secret(n1)) = '\x01'::bytea, 'CHECK 18f FAILED: trying again lost the token';

  -- Another company: cannot see the number or its token, and cannot take it.
  PERFORM set_config('app.client_id', o::text, true);
  ASSERT NOT EXISTS (SELECT 1 FROM app.sender_numbers WHERE id = n1), 'CHECK 18g FAILED: another company sees the number';
  ASSERT NOT EXISTS (SELECT 1 FROM app.whatsapp_secret(n1)), 'CHECK 18h FAILED: another company got the token';
  BEGIN
    PERFORM app.save_whatsapp_number('CHK_WABA', 'CHK_PHONE_1', '+966500000901', 'Other', 'pending', false,
                                     'active', NULL, '\x03'::bytea, NULL);
    RAISE EXCEPTION 'CHECK 18i FAILED: another company took a connected number';
  EXCEPTION WHEN SQLSTATE 'TL010' THEN NULL;
  END;

  -- A second number replaces the first; its token is forgotten.
  PERFORM set_config('app.client_id', c::text, true);
  n2 := app.save_whatsapp_number('CHK_WABA', 'CHK_PHONE_2', '+966500000902', 'Nokhba', 'pending', true,
                                 'connecting', 'Meta: try again', '\x04'::bytea, NULL);
  ASSERT (SELECT status FROM app.sender_numbers WHERE id = n1) = 'disabled', 'CHECK 18k FAILED: the old number is still used';
  ASSERT NOT EXISTS (SELECT 1 FROM app.whatsapp_secret(n1)), 'CHECK 18l FAILED: the old token was kept';
  ASSERT app.client_messaging_block(c) = 'whatsapp_not_connected', 'CHECK 18m FAILED: a number still connecting may send';

  -- Disconnecting forgets the token and stops messages.
  ASSERT app.disconnect_whatsapp(), 'CHECK 18n FAILED: disconnect found nothing';
  ASSERT NOT EXISTS (SELECT 1 FROM app.whatsapp_secret(n2)), 'CHECK 18o FAILED: the token survived disconnecting';
  ASSERT (SELECT sender_number_id FROM app.clients WHERE id = c) IS NULL, 'CHECK 18p FAILED: the number is still in use';
  ASSERT app.client_messaging_block(c) = 'whatsapp_not_connected', 'CHECK 18j FAILED: a company with no number may send';

  RAISE NOTICE 'PASS 18: each company''s WhatsApp number follows its rules';
END $$;

-- ---------------------------------------------------------------------
-- 19. Where companies stopped in Meta's sign-up window (0013)
-- ---------------------------------------------------------------------
DO $$
DECLARE c uuid := '11111111-1111-4111-8111-111111111111';
        o uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
BEGIN
  PERFORM set_config('app.client_id', c::text, true);
  INSERT INTO app.whatsapp_signup_stops (client_id, outcome, step) VALUES (c, 'cancelled', 'PHONE_NUMBER_VERIFICATION');
  BEGIN
    UPDATE app.whatsapp_signup_stops SET step = 'X';
    RAISE EXCEPTION 'CHECK 19a FAILED: the API changed a sign-up stop';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO app.whatsapp_signup_stops (client_id, outcome, step) VALUES (c, 'cancelled', 'not a step; drop table');
    RAISE EXCEPTION 'CHECK 19b FAILED: a step that is not Meta''s name was saved';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  PERFORM set_config('app.client_id', o::text, true);
  ASSERT NOT EXISTS (SELECT 1 FROM app.whatsapp_signup_stops), 'CHECK 19c FAILED: another company sees the stops';
  BEGIN
    INSERT INTO app.whatsapp_signup_stops (client_id, outcome) VALUES (c, 'error');
    RAISE EXCEPTION 'CHECK 19d FAILED: a stop was saved for another company';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'PASS 19: sign-up stops are kept per company and never changed';
END $$;

-- ---------------------------------------------------------------------
-- 20. Staff take over a conversation (0016)
-- ---------------------------------------------------------------------
DO $$
DECLARE c uuid := '11111111-1111-4111-8111-111111111111';
        o uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        d uuid := '33333333-3333-4333-8333-000000000003';
        u uuid := '22222222-2222-4222-8222-000000000002';
BEGIN
  PERFORM set_config('app.client_id', c::text, true);
  UPDATE app.debtors SET agent_paused_at = now(), agent_paused_by = u WHERE id = d;
  ASSERT (SELECT agent_paused_by FROM app.debtors WHERE id = d) = u, 'CHECK 20a FAILED: takeover not saved';
  BEGIN
    UPDATE app.debtors SET agent_paused_at = NULL WHERE id = d;
    RAISE EXCEPTION 'CHECK 20b FAILED: a takeover by someone was saved with no time';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE app.debtors SET agent_paused_by = 'cccccccc-cccc-4ccc-8ccc-000000000001' WHERE id = d;
    RAISE EXCEPTION 'CHECK 20c FAILED: a person of another company took over';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  UPDATE app.debtors SET agent_paused_at = NULL, agent_paused_by = NULL WHERE id = d;
  PERFORM set_config('app.client_id', o::text, true);
  UPDATE app.debtors SET agent_paused_at = now() WHERE id = d;
  PERFORM set_config('app.client_id', c::text, true);
  ASSERT (SELECT agent_paused_at FROM app.debtors WHERE id = d) IS NULL, 'CHECK 20d FAILED: another company took over a conversation';
  RAISE NOTICE 'PASS 20: staff take over only their own company''s conversations';
END $$;

-- ---------------------------------------------------------------------
-- 21. Replies held outside working hours (0017)
-- ---------------------------------------------------------------------
DO $$
DECLARE c uuid := '11111111-1111-4111-8111-111111111111';
        o uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        d uuid := '33333333-3333-4333-8333-000000000003';
        ph uuid;
        m uuid;
        h uuid;
BEGIN
  PERFORM set_config('app.client_id', c::text, true);
  SELECT id INTO ph FROM app.debtor_phones WHERE debtor_id = d LIMIT 1;
  INSERT INTO app.messages (client_id, debtor_id, phone_id, channel, direction, body, status)
    VALUES (c, d, ph, 'whatsapp', 'inbound', 'check 21', 'received') RETURNING id INTO m;
  INSERT INTO app.held_replies (client_id, debtor_id, phone_id, inbound_message_id, body)
    VALUES (c, d, ph, m, 'Thank you') RETURNING id INTO h;
  BEGIN
    INSERT INTO app.held_replies (client_id, debtor_id, phone_id, inbound_message_id, body) VALUES (c, d, ph, m, 'Second');
    RAISE EXCEPTION 'CHECK 21a FAILED: two replies wait for one person';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE app.held_replies SET status = 'sent' WHERE id = h;
    RAISE EXCEPTION 'CHECK 21b FAILED: a reply marked sent with no message';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM app.held_replies WHERE id = h;
    RAISE EXCEPTION 'CHECK 21c FAILED: the API deleted a held reply';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('app.client_id', o::text, true);
  ASSERT NOT EXISTS (SELECT 1 FROM app.held_replies), 'CHECK 21d FAILED: another company sees held replies';
  UPDATE app.held_replies SET status = 'dropped', handled_at = now() WHERE id = h;
  PERFORM set_config('app.client_id', c::text, true);
  ASSERT (SELECT status FROM app.held_replies WHERE id = h) = 'waiting', 'CHECK 21e FAILED: another company changed a held reply';
  RAISE NOTICE 'PASS 21: held replies wait one per person, per company, and are never deleted';
END $$;

-- ---------------------------------------------------------------------
-- 22. Plans: only the system changes them, and new debtors fit the plan (0020)
-- ---------------------------------------------------------------------
DO $$
DECLARE c uuid := '11111111-1111-4111-8111-111111111111';
        o uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        d uuid := '33333333-3333-4333-8333-000000000003';
        n int;
        nd uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.client_id', c::text, true);
  PERFORM set_config('app.actor_type', 'user', true);
  BEGIN
    UPDATE app.clients SET plan = CASE WHEN plan = 'follow_up' THEN 'najiz' ELSE 'follow_up' END WHERE id = c;
    RAISE EXCEPTION 'CHECK 22a FAILED: staff changed the plan without the system';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE app.clients SET debtor_limit = 10000 WHERE id = c;
    RAISE EXCEPTION 'CHECK 22b FAILED: staff raised their own debtor limit';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('app.actor_type', 'system', true);
  BEGIN
    UPDATE app.clients SET next_plan = 'najiz' WHERE id = c;
    RAISE EXCEPTION 'CHECK 22c FAILED: a next plan with no period';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := app.active_debtors();
  -- Earlier checks in this transaction pay some debts: take a debtor who is active now.
  SELECT x.id INTO d FROM app.debtors x
   WHERE x.status <> 'closed' AND EXISTS (SELECT 1 FROM app.debts t WHERE t.debtor_id = x.id AND app.debt_is_active(t.status))
   LIMIT 1;
  ASSERT n > 0, 'CHECK 22d FAILED: no active debtors counted';
  -- Exactly full: a new debt for a debtor already active still fits; a new active debtor does not.
  UPDATE app.clients SET debtor_limit = n WHERE id = c;
  INSERT INTO app.debts (client_id, debtor_id, ref_code, amount_original, amount_outstanding, reason)
    VALUES (c, d, 'CHK-22-1', 10, 10, 'check 22');
  INSERT INTO app.debtors (id, client_id, ref_code, id_type, id_number, full_name)
    VALUES (nd, c, 'D-CHK22', 'iqama', '2999999922', 'Check 22 Debtor');
  BEGIN
    INSERT INTO app.debts (client_id, debtor_id, ref_code, amount_original, amount_outstanding, reason)
      VALUES (c, nd, 'CHK-22-2', 10, 10, 'check 22');
    RAISE EXCEPTION 'CHECK 22e FAILED: a debtor above the plan''s limit was added';
  EXCEPTION WHEN SQLSTATE 'TLLIM' THEN NULL;
  END;
  -- A paid debt does not make anyone active.
  INSERT INTO app.debts (client_id, debtor_id, ref_code, amount_original, amount_outstanding, reason, status)
    VALUES (c, nd, 'CHK-22-3', 10, 0, 'check 22', 'paid');
  UPDATE app.clients SET debtor_limit = n + 1 WHERE id = c;
  INSERT INTO app.debts (client_id, debtor_id, ref_code, amount_original, amount_outstanding, reason)
    VALUES (c, nd, 'CHK-22-4', 10, 10, 'check 22');
  ASSERT app.active_debtors() = n + 1, 'CHECK 22f FAILED: the new debtor is not counted';
  PERFORM set_config('app.client_id', o::text, true);
  ASSERT app.active_debtors() = 0, 'CHECK 22g FAILED: another company''s debtors counted';
  PERFORM set_config('app.client_id', c::text, true);
  RAISE NOTICE 'PASS 22: plans are changed only by the system, and new debtors fit the plan';
END $$;

ROLLBACK;
\echo 'All database checks passed.'

