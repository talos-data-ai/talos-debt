-- =====================================================================
-- 0014: Talos's message templates, written for Meta's rules (1.10, 1.16e)
--
-- These are Talos's own wording (client_id null). When a company connects
-- its WhatsApp number, Talos copies them to the company and submits them to
-- the company's own WhatsApp account for Meta's approval (0013). Before,
-- they existed only in the development seed.
--
-- Meta's WhatsApp Business Messaging Policy lists debt collection among
-- what may not be done on WhatsApp. So every message here is the company's
-- own factual payment reminder (a utility template):
--   - tied to one record: the amount, the reference, the company's name;
--   - no pressure, no penalties, no deadlines that were not agreed, and no
--     mention of courts, Najiz or legal steps (those stay in the dashboard);
--   - always a way to answer: a receipt, a payment date, or "the amount is
--     not right" (which opens a dispute and stops the reminders).
-- Template names say "payment", never "debt". Arabic and English now; Urdu,
-- Bengali and Hindi once a native speaker has checked them (until then
-- those debtors get Arabic, then English).
--
-- The variables are the names sendReminder fills (api/src/whatsapp/outbound.ts).
-- Fixed ids, so the development seed can point its sample messages at them.
-- =====================================================================

INSERT INTO app.message_templates (id, client_id, purpose, language, meta_template_name, meta_category, body, variables, approval_status)
VALUES
  -- First reminder
  ('77777777-7777-4777-8777-000000000001', NULL, 'first_reminder', 'ar', 'payment_reminder', 'utility',
   'مرحباً {{1}}، هذا تذكير بالسداد من {{2}}. المبلغ المستحق {{3}} ريال للمرجع {{4}}. إن كنت قد سددت فنرجو الرد بصورة الإيصال، ويمكنك الرد بأي استفسار.',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000002', NULL, 'first_reminder', 'en', 'payment_reminder', 'utility',
   'Hello {{1}}, this is a payment reminder from {{2}}. The amount due is SAR {{3}} for reference {{4}}. If you have already paid, please reply with the receipt. You can also reply with any question.',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),

  -- Follow-up
  ('77777777-7777-4777-8777-000000000003', NULL, 'follow_up', 'ar', 'payment_follow_up', 'utility',
   'مرحباً {{1}}، لم تستلم {{2}} بعد مبلغ {{3}} ريال للمرجع {{4}}. نرجو الرد بموعد السداد المتوقع، أو بصورة الإيصال، أو إخبارنا إن كان المبلغ غير صحيح.',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000004', NULL, 'follow_up', 'en', 'payment_follow_up', 'utility',
   'Hello {{1}}, {{2}} has not yet received the payment of SAR {{3}} for reference {{4}}. Please reply with when you plan to pay, send the receipt, or tell us if the amount is not right.',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),

  -- Payment received (receipts, 1.13)
  ('77777777-7777-4777-8777-000000000005', NULL, 'payment_received', 'ar', 'payment_received', 'utility',
   'شكراً {{1}}، تم استلام دفعة بقيمة {{2}} ريال للمرجع {{3}}. المبلغ المتبقي {{4}} ريال.',
   '{debtor_name,amount_paid,debt_ref,amount_outstanding}', 'draft'),
  ('77777777-7777-4777-8777-000000000006', NULL, 'payment_received', 'en', 'payment_received', 'utility',
   'Thank you {{1}}, we received a payment of SAR {{2}} for reference {{3}}. The remaining amount is SAR {{4}}.',
   '{debtor_name,amount_paid,debt_ref,amount_outstanding}', 'draft'),

  -- The last reminder by WhatsApp
  ('77777777-7777-4777-8777-000000000007', NULL, 'final_notice', 'ar', 'payment_last_reminder', 'utility',
   'مرحباً {{1}}، هذا آخر تذكير عبر واتساب من {{2}} بمبلغ {{3}} ريال للمرجع {{4}}. نرجو الرد لترتيب السداد، أو إخبارنا إن كان المبلغ غير صحيح، ليتابع معك الفريق.',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000008', NULL, 'final_notice', 'en', 'payment_last_reminder', 'utility',
   'Hello {{1}}, this is the last WhatsApp reminder from {{2}} about SAR {{3}} for reference {{4}}. Please reply to arrange payment, or tell us if the amount is not right, so the team can follow up with you.',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),

  -- The Nafath number, from Talos's own number to a company's owner (5.4). Never copied to companies.
  ('77777777-7777-4777-8777-000000000009', NULL, 'nafath_code', 'ar', 'talos_nafath_number', 'utility',
   'تسجّل تالوس الدخول إلى ناجز لصالح {{1}}. افتح تطبيق نفاذ واختر الرقم {{2}} للموافقة. إن لم تطلب ذلك من تالوس فتجاهل هذه الرسالة.',
   '{client_name,code}', 'draft'),
  ('77777777-7777-4777-8777-000000000010', NULL, 'nafath_code', 'en', 'talos_nafath_number', 'utility',
   'Talos is signing in to Najiz for {{1}}. Open the Nafath app and choose the number {{2}} to approve. If you did not ask Talos to do this, ignore this message.',
   '{client_name,code}', 'draft')
ON CONFLICT (id) DO NOTHING;
