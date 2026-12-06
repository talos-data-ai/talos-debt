# Template check by native speakers (step 1.10b)

Talos sends four WhatsApp messages to the people who owe a company money. They are written in Urdu, Bengali and Hindi in migration `db/migrations/0021_more_template_languages.sql`, but **they are not used until a native speaker of each language has checked them**.

## What to check, for each message

- It says the same as the English, in plain words a courier or worker would use every day.
- It is polite and calm: no pressure, no threat, nothing about courts, police, lawsuits or fines (Meta's rules and Talos's own).
- The variables `{{1}}`, `{{2}}`... stay exactly as they are, in this order, and none is at the very start or very end of the message. Meta fills them in: what each one is, is written under each message.
- The word for riyal is the one people use in Saudi Arabia.

Write any change next to the message. Do not change the English.

## When a language is checked

1. Put the corrections in a **new** migration (never edit 0021 once it has run), like `0015_template_endings.sql`, and run the API tests.
2. Add the language to `WHATSAPP_TEMPLATE_LANGUAGES` (for example `ar,en,ur`) where the API runs.
3. Companies get the new language when they connect, or when an owner presses "try again" on the WhatsApp page. Meta then approves each one on the company's own account.
4. Tick step 1.10b in CLAUDE.md once all three are done.

## Urdu

### First reminder (`payment_reminder`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is a payment reminder from {{2}}. The amount due is SAR {{3}} for reference {{4}}. If you have already paid, please reply with the receipt. You can also reply with any question.

Urdu:

> السلام علیکم {{1}}، یہ {{2}} کی طرف سے ادائیگی کی یاد دہانی ہے۔ واجب الادا رقم {{3}} ریال ہے، حوالہ نمبر {{4}}۔ اگر آپ ادائیگی کر چکے ہیں تو براہ کرم رسید بھیج دیں۔ آپ کوئی بھی سوال جواب میں لکھ سکتے ہیں۔

Checked by: ............  Changes: ............

### Follow-up (`payment_follow_up`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is a follow-up from {{2}}. We have not yet received the payment of SAR {{3}} for reference {{4}}. Please reply with when you plan to pay, send the receipt, or tell us if the amount is not right.

Urdu:

> السلام علیکم {{1}}، یہ {{2}} کی طرف سے یاد دہانی ہے۔ ہمیں ابھی تک {{3}} ریال کی ادائیگی موصول نہیں ہوئی، حوالہ نمبر {{4}}۔ براہ کرم بتائیں کہ آپ کب ادائیگی کریں گے، یا رسید بھیجیں، یا اگر رقم درست نہیں ہے تو ہمیں بتائیں۔

Checked by: ............  Changes: ............

### Payment received (`payment_received`)

Variables: {{1}} the person's name, {{2}} the amount paid, {{3}} the reference, {{4}} the amount still owed.

English: Thank you {{1}}, we received a payment of SAR {{2}} for reference {{3}}. The remaining amount is SAR {{4}}. You can reply with any question.

Urdu:

> شکریہ {{1}}، ہمیں {{2}} ریال کی ادائیگی موصول ہو گئی ہے، حوالہ نمبر {{3}}۔ باقی رقم {{4}} ریال ہے۔ آپ کوئی بھی سوال جواب میں لکھ سکتے ہیں۔

Checked by: ............  Changes: ............

### Last reminder (`payment_last_reminder`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is the last WhatsApp reminder from {{2}} about SAR {{3}} for reference {{4}}. Please reply to arrange payment, or tell us if the amount is not right, so the team can follow up with you.

Urdu:

> السلام علیکم {{1}}، یہ {{2}} کی طرف سے واٹس ایپ پر آخری یاد دہانی ہے، {{3}} ریال کے بارے میں، حوالہ نمبر {{4}}۔ براہ کرم ادائیگی کا انتظام کرنے کے لیے جواب دیں، یا اگر رقم درست نہیں ہے تو ہمیں بتائیں، تاکہ ٹیم آپ سے رابطہ کر سکے۔

Checked by: ............  Changes: ............

## Bengali

### First reminder (`payment_reminder`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is a payment reminder from {{2}}. The amount due is SAR {{3}} for reference {{4}}. If you have already paid, please reply with the receipt. You can also reply with any question.

Bengali:

> হ্যালো {{1}}, এটি {{2}}-এর পক্ষ থেকে পেমেন্টের একটি রিমাইন্ডার। পরিশোধযোগ্য পরিমাণ {{3}} রিয়াল, রেফারেন্স নম্বর {{4}}। আপনি যদি ইতিমধ্যে পরিশোধ করে থাকেন, তাহলে অনুগ্রহ করে রসিদটি পাঠান। যেকোনো প্রশ্ন থাকলে এখানে উত্তর দিতে পারেন।

Checked by: ............  Changes: ............

### Follow-up (`payment_follow_up`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is a follow-up from {{2}}. We have not yet received the payment of SAR {{3}} for reference {{4}}. Please reply with when you plan to pay, send the receipt, or tell us if the amount is not right.

Bengali:

> হ্যালো {{1}}, এটি {{2}}-এর পক্ষ থেকে একটি ফলো-আপ বার্তা। {{3}} রিয়ালের পেমেন্ট এখনো পাওয়া যায়নি, রেফারেন্স নম্বর {{4}}। অনুগ্রহ করে জানান কবে পরিশোধ করবেন, অথবা রসিদ পাঠান, অথবা পরিমাণ ঠিক না হলে আমাদের জানান।

Checked by: ............  Changes: ............

### Payment received (`payment_received`)

Variables: {{1}} the person's name, {{2}} the amount paid, {{3}} the reference, {{4}} the amount still owed.

English: Thank you {{1}}, we received a payment of SAR {{2}} for reference {{3}}. The remaining amount is SAR {{4}}. You can reply with any question.

Bengali:

> ধন্যবাদ {{1}}, আমরা {{2}} রিয়ালের পেমেন্ট পেয়েছি, রেফারেন্স নম্বর {{3}}। বাকি পরিমাণ {{4}} রিয়াল। যেকোনো প্রশ্ন থাকলে এখানে উত্তর দিতে পারেন।

Checked by: ............  Changes: ............

### Last reminder (`payment_last_reminder`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is the last WhatsApp reminder from {{2}} about SAR {{3}} for reference {{4}}. Please reply to arrange payment, or tell us if the amount is not right, so the team can follow up with you.

Bengali:

> হ্যালো {{1}}, এটি {{2}}-এর পক্ষ থেকে হোয়াটসঅ্যাপে শেষ রিমাইন্ডার, {{3}} রিয়ালের বিষয়ে, রেফারেন্স নম্বর {{4}}। পরিশোধের ব্যবস্থা করতে অনুগ্রহ করে উত্তর দিন, অথবা পরিমাণ ঠিক না হলে আমাদের জানান, যাতে টিম আপনার সাথে যোগাযোগ করতে পারে।

Checked by: ............  Changes: ............

## Hindi

### First reminder (`payment_reminder`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is a payment reminder from {{2}}. The amount due is SAR {{3}} for reference {{4}}. If you have already paid, please reply with the receipt. You can also reply with any question.

Hindi:

> नमस्ते {{1}}, यह {{2}} की ओर से भुगतान का रिमाइंडर है। बकाया राशि {{3}} रियाल है, संदर्भ संख्या {{4}}। अगर आप भुगतान कर चुके हैं, तो कृपया रसीद भेज दें। आप कोई भी सवाल यहाँ लिखकर पूछ सकते हैं।

Checked by: ............  Changes: ............

### Follow-up (`payment_follow_up`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is a follow-up from {{2}}. We have not yet received the payment of SAR {{3}} for reference {{4}}. Please reply with when you plan to pay, send the receipt, or tell us if the amount is not right.

Hindi:

> नमस्ते {{1}}, यह {{2}} की ओर से एक फ़ॉलो-अप संदेश है। {{3}} रियाल का भुगतान अभी तक नहीं मिला है, संदर्भ संख्या {{4}}। कृपया बताएं कि आप कब भुगतान करेंगे, या रसीद भेजें, या अगर राशि सही नहीं है तो हमें बताएं।

Checked by: ............  Changes: ............

### Payment received (`payment_received`)

Variables: {{1}} the person's name, {{2}} the amount paid, {{3}} the reference, {{4}} the amount still owed.

English: Thank you {{1}}, we received a payment of SAR {{2}} for reference {{3}}. The remaining amount is SAR {{4}}. You can reply with any question.

Hindi:

> धन्यवाद {{1}}, हमें {{2}} रियाल का भुगतान मिल गया है, संदर्भ संख्या {{3}}। बाकी राशि {{4}} रियाल है। आप कोई भी सवाल यहाँ लिखकर पूछ सकते हैं।

Checked by: ............  Changes: ............

### Last reminder (`payment_last_reminder`)

Variables: {{1}} the person's name, {{2}} the company, {{3}} the amount, {{4}} the reference.

English: Hello {{1}}, this is the last WhatsApp reminder from {{2}} about SAR {{3}} for reference {{4}}. Please reply to arrange payment, or tell us if the amount is not right, so the team can follow up with you.

Hindi:

> नमस्ते {{1}}, यह {{2}} की ओर से व्हाट्सऐप पर आखिरी रिमाइंडर है, {{3}} रियाल के बारे में, संदर्भ संख्या {{4}}। कृपया भुगतान की व्यवस्था करने के लिए जवाब दें, या अगर राशि सही नहीं है तो हमें बताएं, ताकि टीम आपसे संपर्क कर सके।

Checked by: ............  Changes: ............
