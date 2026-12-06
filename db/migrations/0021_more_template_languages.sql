-- =====================================================================
-- 0021: Talos's templates in Urdu, Bengali and Hindi (step 1.10b)
--
-- Many debtors are couriers and workers who read Urdu, Bengali or Hindi
-- better than Arabic or English. These are the same four messages as 0014
-- and 0015 (first reminder, follow-up, payment received, last reminder),
-- with the same meaning, the same variables in the same order, and the same
-- rules (1.16e): the company's own factual payment reminder, tied to one
-- record, no pressure, no legal steps, always a way to answer. Meta's text
-- rules hold too: no variable at the start or the end, none side by side
-- (tested for every Talos template in api/test/whatsapp-connect.test.ts).
--
-- DRAFTS UNTIL A NATIVE SPEAKER HAS CHECKED THEM. They are not copied to any
-- company nor sent to Meta until their language is added to
-- WHATSAPP_TEMPLATE_LANGUAGES (default "ar,en"). Until then those debtors
-- get Arabic, then English, as before. A fix found in the check goes in a
-- new migration, like 0015.
--
-- The Nafath number (nafath_code) goes only to Saudi company owners: it
-- stays in Arabic and English.
-- =====================================================================

INSERT INTO app.message_templates (id, client_id, purpose, language, meta_template_name, meta_category, body, variables, approval_status)
VALUES
  -- First reminder
  ('77777777-7777-4777-8777-000000000011', NULL, 'first_reminder', 'ur', 'payment_reminder', 'utility',
   'السلام علیکم {{1}}، یہ {{2}} کی طرف سے ادائیگی کی یاد دہانی ہے۔ واجب الادا رقم {{3}} ریال ہے، حوالہ نمبر {{4}}۔ اگر آپ ادائیگی کر چکے ہیں تو براہ کرم رسید بھیج دیں۔ آپ کوئی بھی سوال جواب میں لکھ سکتے ہیں۔',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000012', NULL, 'first_reminder', 'bn', 'payment_reminder', 'utility',
   'হ্যালো {{1}}, এটি {{2}}-এর পক্ষ থেকে পেমেন্টের একটি রিমাইন্ডার। পরিশোধযোগ্য পরিমাণ {{3}} রিয়াল, রেফারেন্স নম্বর {{4}}। আপনি যদি ইতিমধ্যে পরিশোধ করে থাকেন, তাহলে অনুগ্রহ করে রসিদটি পাঠান। যেকোনো প্রশ্ন থাকলে এখানে উত্তর দিতে পারেন।',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000013', NULL, 'first_reminder', 'hi', 'payment_reminder', 'utility',
   'नमस्ते {{1}}, यह {{2}} की ओर से भुगतान का रिमाइंडर है। बकाया राशि {{3}} रियाल है, संदर्भ संख्या {{4}}। अगर आप भुगतान कर चुके हैं, तो कृपया रसीद भेज दें। आप कोई भी सवाल यहाँ लिखकर पूछ सकते हैं।',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),

  -- Follow-up
  ('77777777-7777-4777-8777-000000000014', NULL, 'follow_up', 'ur', 'payment_follow_up', 'utility',
   'السلام علیکم {{1}}، یہ {{2}} کی طرف سے یاد دہانی ہے۔ ہمیں ابھی تک {{3}} ریال کی ادائیگی موصول نہیں ہوئی، حوالہ نمبر {{4}}۔ براہ کرم بتائیں کہ آپ کب ادائیگی کریں گے، یا رسید بھیجیں، یا اگر رقم درست نہیں ہے تو ہمیں بتائیں۔',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000015', NULL, 'follow_up', 'bn', 'payment_follow_up', 'utility',
   'হ্যালো {{1}}, এটি {{2}}-এর পক্ষ থেকে একটি ফলো-আপ বার্তা। {{3}} রিয়ালের পেমেন্ট এখনো পাওয়া যায়নি, রেফারেন্স নম্বর {{4}}। অনুগ্রহ করে জানান কবে পরিশোধ করবেন, অথবা রসিদ পাঠান, অথবা পরিমাণ ঠিক না হলে আমাদের জানান।',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000016', NULL, 'follow_up', 'hi', 'payment_follow_up', 'utility',
   'नमस्ते {{1}}, यह {{2}} की ओर से एक फ़ॉलो-अप संदेश है। {{3}} रियाल का भुगतान अभी तक नहीं मिला है, संदर्भ संख्या {{4}}। कृपया बताएं कि आप कब भुगतान करेंगे, या रसीद भेजें, या अगर राशि सही नहीं है तो हमें बताएं।',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),

  -- Payment received
  ('77777777-7777-4777-8777-000000000017', NULL, 'payment_received', 'ur', 'payment_received', 'utility',
   'شکریہ {{1}}، ہمیں {{2}} ریال کی ادائیگی موصول ہو گئی ہے، حوالہ نمبر {{3}}۔ باقی رقم {{4}} ریال ہے۔ آپ کوئی بھی سوال جواب میں لکھ سکتے ہیں۔',
   '{debtor_name,amount_paid,debt_ref,amount_outstanding}', 'draft'),
  ('77777777-7777-4777-8777-000000000018', NULL, 'payment_received', 'bn', 'payment_received', 'utility',
   'ধন্যবাদ {{1}}, আমরা {{2}} রিয়ালের পেমেন্ট পেয়েছি, রেফারেন্স নম্বর {{3}}। বাকি পরিমাণ {{4}} রিয়াল। যেকোনো প্রশ্ন থাকলে এখানে উত্তর দিতে পারেন।',
   '{debtor_name,amount_paid,debt_ref,amount_outstanding}', 'draft'),
  ('77777777-7777-4777-8777-000000000019', NULL, 'payment_received', 'hi', 'payment_received', 'utility',
   'धन्यवाद {{1}}, हमें {{2}} रियाल का भुगतान मिल गया है, संदर्भ संख्या {{3}}। बाकी राशि {{4}} रियाल है। आप कोई भी सवाल यहाँ लिखकर पूछ सकते हैं।',
   '{debtor_name,amount_paid,debt_ref,amount_outstanding}', 'draft'),

  -- The last reminder by WhatsApp
  ('77777777-7777-4777-8777-000000000020', NULL, 'final_notice', 'ur', 'payment_last_reminder', 'utility',
   'السلام علیکم {{1}}، یہ {{2}} کی طرف سے واٹس ایپ پر آخری یاد دہانی ہے، {{3}} ریال کے بارے میں، حوالہ نمبر {{4}}۔ براہ کرم ادائیگی کا انتظام کرنے کے لیے جواب دیں، یا اگر رقم درست نہیں ہے تو ہمیں بتائیں، تاکہ ٹیم آپ سے رابطہ کر سکے۔',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000021', NULL, 'final_notice', 'bn', 'payment_last_reminder', 'utility',
   'হ্যালো {{1}}, এটি {{2}}-এর পক্ষ থেকে হোয়াটসঅ্যাপে শেষ রিমাইন্ডার, {{3}} রিয়ালের বিষয়ে, রেফারেন্স নম্বর {{4}}। পরিশোধের ব্যবস্থা করতে অনুগ্রহ করে উত্তর দিন, অথবা পরিমাণ ঠিক না হলে আমাদের জানান, যাতে টিম আপনার সাথে যোগাযোগ করতে পারে।',
   '{debtor_name,client_name,amount,debt_ref}', 'draft'),
  ('77777777-7777-4777-8777-000000000022', NULL, 'final_notice', 'hi', 'payment_last_reminder', 'utility',
   'नमस्ते {{1}}, यह {{2}} की ओर से व्हाट्सऐप पर आखिरी रिमाइंडर है, {{3}} रियाल के बारे में, संदर्भ संख्या {{4}}। कृपया भुगतान की व्यवस्था करने के लिए जवाब दें, या अगर राशि सही नहीं है तो हमें बताएं, ताकि टीम आपसे संपर्क कर सके।',
   '{debtor_name,client_name,amount,debt_ref}', 'draft')
ON CONFLICT (id) DO NOTHING;
