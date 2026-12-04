-- =====================================================================
-- 0015: Two of Talos's English templates reworded for Meta's text rules
-- (1.16b)
--
-- Meta refuses any template whose text starts or ends with a variable
-- (error 2388299, "Variables can't be at the start or end of the template"),
-- and punctuation after the last variable still counts as the end. The
-- English text from 0014 ended with "SAR {{4}}.", so Meta refused it when
-- Sal created it on Talos's test account (4 December 2026). It now ends with
-- the same invitation to reply as the payment reminder.
--
-- Meta also refuses two variables side by side. The English follow-up began
-- "Hello {{1}}, {{2}} has not yet received", with only a comma between them,
-- so it now names the company after a few words. Same meaning, same
-- variables in the same order.
--
-- Only rows still holding the old text and not yet sent to Meta are changed:
-- Talos's own rows and any company copy waiting as a draft. The Arabic texts
-- were never affected. api/test/whatsapp-connect.test.ts checks every one of
-- Talos's templates against these rules (templateBodyProblem).
-- =====================================================================

UPDATE app.message_templates
   SET body = 'Thank you {{1}}, we received a payment of SAR {{2}} for reference {{3}}. The remaining amount is SAR {{4}}. You can reply with any question.'
 WHERE meta_template_name = 'payment_received'
   AND language = 'en'
   AND body = 'Thank you {{1}}, we received a payment of SAR {{2}} for reference {{3}}. The remaining amount is SAR {{4}}.'
   AND meta_template_id IS NULL;

UPDATE app.message_templates
   SET body = 'Hello {{1}}, this is a follow-up from {{2}}. We have not yet received the payment of SAR {{3}} for reference {{4}}. Please reply with when you plan to pay, send the receipt, or tell us if the amount is not right.'
 WHERE meta_template_name = 'payment_follow_up'
   AND language = 'en'
   AND body = 'Hello {{1}}, {{2}} has not yet received the payment of SAR {{3}} for reference {{4}}. Please reply with when you plan to pay, send the receipt, or tell us if the amount is not right.'
   AND meta_template_id IS NULL;
