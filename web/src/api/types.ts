/** Shapes returned by the API (api/src/routes). Amounts are text, never numbers. */

export type Money = string;

export type DebtStatus =
  | 'open' | 'in_follow_up' | 'promised' | 'partly_paid' | 'paid' | 'disputed'
  | 'paused' | 'legal_ready' | 'in_legal' | 'written_off' | 'closed';

export const DEBT_STATUSES: DebtStatus[] = [
  'open', 'in_follow_up', 'promised', 'partly_paid', 'paid', 'disputed',
  'paused', 'legal_ready', 'in_legal', 'written_off', 'closed',
];

export type Role = 'owner' | 'admin' | 'staff' | 'viewer';
export type Language = 'ar' | 'en' | 'ur' | 'bn' | 'hi';

export interface Me {
  user: { id: string; fullName: string; role: Role };
  client:
    | ({ id: string; legal_name: string; trade_name: string | null; sector: string | null; plan: string | null; status: string } & Partial<MeBilling>)
    | null;
}

// ------------------------------------------------------------------ billing (7.6)

export type BillingStatus = 'trial' | 'active' | 'unpaid' | 'cancelled';
/** Why Talos may not message the company's debtors now (app.client_messaging_block). */
export type ClientBlock =
  | 'setup_not_finished' | 'account_not_active' | 'no_authorization' | 'payment_needed' | 'trial_ended' | 'subscription_ended'
  | 'whatsapp_not_connected';

/** What every page needs to show a billing notice. */
export interface MeBilling {
  /** Active debtors the plan covers, and how many there are now (7.7). */
  debtor_limit: number;
  active_debtors: number;
  billing_status: BillingStatus;
  block: ClientBlock | null;
  free_until: string | null;
  paid_until: string | null;
  cancel_at_period_end: boolean;
  has_card: boolean;
}

export interface BillingCard {
  brand: string | null;
  last_four: string;
  exp_month: number | null;
  exp_year: number | null;
}

export interface BillingCharge {
  id: string;
  reason: 'trial_end' | 'renewal' | 'retry' | 'pay_now' | 'upgrade';
  plan: 'follow_up' | 'legal' | 'najiz';
  billing_period: 'monthly' | 'yearly';
  amount: Money;
  vat_amount: Money;
  period_start: string;
  period_end: string;
  status: 'sending' | 'paid' | 'failed';
  failure_code: string | null;
  failure_message: string | null;
  created_at: string;
  brand: string | null;
  last_four: string | null;
}

export interface BillingGateway {
  provider: 'moyasar' | 'fake';
  publishable_key: string;
  tokens_url: string;
  callback_url: string;
  metadata: Record<string, string>;
}

export interface Billing {
  plan: 'follow_up' | 'legal' | 'najiz';
  billing_period: 'monthly' | 'yearly';
  billing_status: BillingStatus;
  trial_ends_at: string | null;
  founding_member: boolean;
  free_until: string | null;
  paid_until: string | null;
  next_charge_at: string | null;
  cancel_at_period_end: boolean;
  cancelled_at: string | null;
  block: ClientBlock | null;
  /** One period, tax included. Null until prices are set. */
  price: { amount: Money; vat: Money; net: Money } | null;
  card: BillingCard | null;
  charges: BillingCharge[];
  /** A payment is due now and a card is saved. */
  can_pay: boolean;
  /** Null until payments are set up. */
  gateway: BillingGateway | null;
  /** Active debtors the plan covers, and how many there are now (7.7). */
  debtor_limit: number;
  active_debtors: number;
  /** Talos gave the company its own price: the plan is changed by asking Talos. */
  custom_price: boolean;
  /** A change chosen during the paid period, made when it ends. */
  next_plan: PlanKey | null;
  next_billing_period: BillingPeriod | null;
  /** What the next renewal costs, that change included. */
  renewal_price: { amount: Money; vat: Money; net: Money } | null;
  /** Every plan and period with what choosing it would do. Empty with the company's own price. */
  options: PlanOption[];
}

export interface PlanOption {
  plan: PlanKey;
  period: BillingPeriod;
  price: { amount: Money; vat: Money; net: Money };
  /** current: the plan now. now: at once. upgrade: at once, paying due_now for the days left. renewal: when the paid period ends. */
  change: 'current' | 'now' | 'upgrade' | 'renewal';
  due_now: { amount: Money; vat: Money; net: Money } | null;
}

export type PlanChangeResult =
  | { status: 'changed'; when: 'now' | 'renewal'; at: string | null; charge_id?: string }
  | { status: 'kept' };

/** The company's details printed on its tax invoices (7.8). */
export interface InvoiceDetails {
  legal_name: string;
  cr_number: string;
  vat_number: string | null;
  address_building: string | null;
  address_street: string | null;
  address_district: string | null;
  address_city: string | null;
  address_postal: string | null;
}
export type InvoiceField = 'address_building' | 'address_street' | 'address_district' | 'address_city' | 'address_postal';

export interface InvoiceItem {
  id: string;
  kind: 'invoice' | 'credit_note';
  number: string;
  issued_at: string;
  total_amount: Money;
  vat_amount: Money;
  net_amount: Money;
  /** ready: cleared by ZATCA (or made before Talos is connected to it). waiting: being sent to ZATCA. checking: Talos is looking at it. */
  state: 'ready' | 'waiting' | 'checking';
  original_number: string | null;
}

export interface Invoices {
  /** False until Talos issues tax invoices. */
  enabled: boolean;
  details: InvoiceDetails;
  /** What is still needed before an invoice can be made. */
  missing: InvoiceField[];
  invoices: InvoiceItem[];
}

export interface InvoiceDetailsInput {
  vat_number: string;
  address_building: string;
  address_street: string;
  address_district: string;
  address_city: string;
  address_postal: string;
}

/** Typed in the browser and sent straight to the payment provider, never to Talos. */
export interface CardInput {
  name: string;
  number: string;
  month: number;
  /** Two digits. */
  year: number;
  cvc: string;
}

export interface CardResult {
  card: BillingCard;
  /** Present when a payment was due and was taken (or is being checked). */
  payment?: 'paid' | 'pending';
}

export interface Totals {
  total_owed: Money;
  recovered: Money;
  promised: Money;
  disputed: Money;
  in_legal: Money;
  open_balance: Money;
  enforceable_share_pct: string | null;
  paper_notes_at_risk: number | string;
}

export interface DebtRow {
  client_id: string;
  debt_id: string;
  ref_code: string;
  debtor_id: string;
  full_name: string;
  amount_original: Money;
  amount_outstanding: Money;
  status: DebtStatus;
  attempts_count: number;
  last_contact_at: string | null;
  last_reply_at: string | null;
  instrument_type: string;
  directly_enforceable: boolean;
  enforceable_until: string | null;
}

export interface DebtPage {
  total: number;
  limit: number;
  offset: number;
  items: DebtRow[];
}

export interface Phone {
  id: string;
  phone_e164: string;
  label: string | null;
  is_primary: boolean;
  has_whatsapp: boolean | null;
  status: 'active' | 'wrong_number' | 'unreachable' | 'opted_out';
}

export interface Debtor {
  id: string;
  ref_code: string;
  debtor_kind: string;
  id_type: string;
  id_number: string;
  full_name: string;
  full_name_ar: string | null;
  nationality: string | null;
  preferred_language: Language;
  employment_status: string | null;
  status: string;
  notes: string | null;
  created_at: string;
}

export type TimelineEvent =
  | { kind: 'message'; id: string; debt_id: string | null; at: string;
      data: { direction: 'inbound' | 'outbound'; channel: string; body: string; status: string; ai_generated: boolean;
        /** A picture or file the person sent (1.13). */
        media_document_id?: string | null } }
  | { kind: 'payment'; id: string; debt_id: string; at: string;
      data: { amount: Money; method: string; status: 'pending_approval' | 'approved' | 'rejected'; rejection_reason: string | null } }
  | { kind: 'promise'; id: string; debt_id: string; at: string;
      data: { promised_amount: Money | null; promised_date: string; status: 'pending' | 'kept' | 'partly_kept' | 'broken' | 'cancelled' } }
  | { kind: 'dispute'; id: string; debt_id: string; at: string;
      data: { reason: string; status: 'open' | 'resolved_valid' | 'resolved_invalid'; resolution_note: string | null } };

export interface DebtorDetail {
  debtor: Debtor;
  phones: Phone[];
  debts: DebtRow[];
  timeline: TimelineEvent[];
}

export interface PaymentToReview {
  id: string;
  amount: Money;
  method: string;
  paid_at: string | null;
  extracted_details: { bank?: string; reference?: string; date?: string } | null;
  ai_match_confidence: string | null;
  proof_document_id: string | null;
  created_at: string;
  debt_id: string;
  debt_ref: string;
  amount_outstanding: Money;
  debtor_id: string;
  full_name: string;
}

export interface DisputeToReview {
  id: string;
  reason: string;
  created_at: string;
  debt_id: string;
  debt_ref: string;
  amount_outstanding: Money;
  debtor_id: string;
  full_name: string;
}

export interface Approvals {
  payments: PaymentToReview[];
  disputes: DisputeToReview[];
}

export interface WaitingReminder {
  task_id: string;
  due_at: string;
  attempt_number: number | null;
  debt_id: string;
  ref_code: string;
  amount_outstanding: Money;
  debt_status: DebtStatus;
  debtor_id: string;
  full_name: string;
  preferred_language: Language;
}

export interface WaitingReminders {
  auto_send: boolean;
  reminders: WaitingReminder[];
}

export interface Notification {
  id: string;
  kind: 'reply' | 'payment_to_review' | 'dispute' | 'promise_broken' | 'legal_ready' | 'import_done' | 'system';
  title: string;
  target_table: string | null;
  target_id: string | null;
  read_at: string | null;
  created_at: string;
  /**
   * The details the text is built from, so it shows in the reader's language.
   * `title` (English, from the server) is only the fallback.
   */
  data?: NotificationData | null;
}

/** The facts a notification is built from (API: app.notifications.data, migration 0007). */
export interface NotificationData {
  event?:
    | 'receipt' | 'dispute' | 'needs_reply' | 'reply_held' | 'legal_ready' | 'replied_after_last'
    | 'promise_broken' | 'promise_partly' | 'not_sent' | 'send_failed' | 'maybe_not_sent' | 'summary'
    | 'najiz_filed' | 'najiz_stopped' | 'najiz_status' | 'setup_done'
    | 'billing_paid' | 'billing_failed' | 'trial_ending' | 'trial_ended' | 'renewal_soon' | 'subscription_cancelled' | 'subscription_ended'
    | 'invoice_ready' | 'credit_note_ready' | 'invoice_rejected' | 'invoice_details_needed'
    | 'whatsapp_connected' | 'whatsapp_problem' | 'template_refused' | 'whatsapp_name_declined' | 'whatsapp_quality'
    | 'receipt_again' | 'file_sent' | 'held_expired' | 'plan_changed';
  name?: string;
  /** The plan a company moved to (plan_changed). */
  plan?: PlanKey;
  /** The company's WhatsApp number (whatsapp_*). */
  phone?: string;
  /** A template's language (template_refused). */
  language?: string;
  ref?: string | null;
  amount?: string;
  reminders?: number;
  /** Najiz request number (najiz_filed, najiz_status), or a tax invoice number (invoice_ready...). */
  number?: string;
  /** The status read from Najiz, as Najiz writes it (najiz_status). */
  status?: string;
  date?: string;
  debtor_id?: string;
  summary?: Partial<Record<'reminders_sent' | 'replies' | 'promises' | 'payments_to_review' | 'disputes' | 'legal_ready' | 'waiting_approval', number>>;
}

export interface FollowUpRules {
  interval_days: number;
  max_attempts: number;
  legal_after_attempts: number;
  promise_grace_days: number;
  working_hours_start: string;
  working_hours_end: string;
  working_days: number[];
  auto_send: boolean;
  timezone: string;
}

export interface Summary {
  reminders_sent: number;
  promises_open: number;
  legal: number;
  statuses: Partial<Record<DebtStatus, { count: number; outstanding: Money }>>;
}

export interface User {
  id: string;
  full_name: string;
  email: string;
  role: Role;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
}

export interface Template {
  id: string;
  purpose: string;
  language: Language;
  meta_template_name: string;
  approval_status: 'draft' | 'submitted' | 'approved' | 'rejected' | 'paused' | 'disabled';
  body: string;
  shared: boolean;
}

export type DocType =
  | 'national_id' | 'iqama' | 'employment_contract' | 'promissory_note' | 'cheque' | 'judgment'
  | 'contract' | 'invoice' | 'receipt' | 'payment_proof' | 'other';

/** A stored file (api/src/routes/documents.ts). Documents are evidence, so they cannot be deleted. */
export interface DocumentInfo {
  id: string;
  debtor_id: string | null;
  debt_id: string | null;
  doc_type: string;
  file_name: string;
  mime_type: string;
  size_bytes: number | string;
  source: string;
  created_at: string;
}

export interface Task {
  id: string;
  task_type: 'send_reminder' | 'promise_check' | 'call' | 'mark_legal_ready';
  attempt_number: number | null;
  due_at: string;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled';
  skip_reason: string | null;
  approved_at: string | null;
}

export interface ImportIssue {
  row: number | null;
  column: string | null;
  cell: string | null;
  message: string;
}

export interface ImportReport {
  id: string;
  status: 'validating' | 'ready' | 'failed' | 'confirmed' | 'cancelled';
  file_name: string;
  rows_total: number | null;
  rows_ok: number | null;
  rows_failed: number | null;
  summary: {
    rows: number; rows_with_errors: number; debtors_new: number; debtors_existing: number; debts: number;
    total_amount: Money; enforceable_amount: Money; instruments_new: number; instruments_reused: number; phones_new: number;
  } | null;
  errors: ImportIssue[] | null;
  warnings: ImportIssue[] | null;
  created_at: string;
}

export interface NewDebtorInput {
  full_name: string;
  full_name_ar?: string;
  id_type?: 'national_id' | 'iqama' | 'passport' | 'cr';
  id_number: string;
  nationality?: string;
  preferred_language: Language;
  phones: string[];
  debts: { amount: string; reason: string; due_date?: string; instrument?: { type: string; reference_number?: string } }[];
}

// --------------------------------------------- legal and Najiz (Phase 5)

/** A legal case status in the database (`app.legal_cases.status`). */
export type LegalStatus =
  | 'ready' | 'approved' | 'submitted' | 'order_issued' | 'measures_applied' | 'settled' | 'closed' | 'withdrawn';

/**
 * Where a debt stands on its way to Najiz, as the Legal page shows it:
 * details missing, ready for the client to approve, approved and waiting
 * to be filed, being filed now, then the case status after filing.
 */
export type LegalStage =
  | 'missing' | 'to_approve' | 'approved' | 'filing'
  | 'submitted' | 'order_issued' | 'measures_applied' | 'settled' | 'closed' | 'withdrawn';

/** One thing Najiz asks for (docs/najiz-filing.md). */
export type NajizField =
  | 'owner_id' | 'unified_number' | 'iban' | 'cr_file' | 'contract_file'
  | 'debtor_name' | 'debtor_id' | 'debtor_nationality'
  | 'note_type' | 'note_file' | 'note_place' | 'note_date' | 'note_due';

export interface LegalRow {
  debt_id: string;
  debtor_id: string;
  full_name: string;
  ref_code: string;
  amount_outstanding: Money;
  instrument_type: string;
  case_id: string | null;
  stage: LegalStage;
  /** What Najiz needs that is still missing; empty when complete. */
  missing: NajizField[];
  najiz_request_number: string | null;
  najiz_status: string | null;
  najiz_circuit: string | null;
  submitted_at: string | null;
  najiz_status_checked_at: string | null;
  legal_ready_at: string;
}

export interface LegalEvent {
  id: string;
  status: LegalStatus;
  /** As Najiz shows it, when it was read from Najiz. */
  najiz_status: string | null;
  note: string | null;
  source: 'staff' | 'najiz_filing' | 'najiz_check';
  recorded_by_name: string | null;
  recorded_at: string;
}

export type NajizFileKind = 'cr' | 'establishment_contract' | 'partners_decision' | 'promissory_note';
/** Files the client can upload from the case page (the API does not take partners' decisions yet). */
export type NajizUploadKind = 'cr' | 'establishment_contract' | 'promissory_note';

/** Everything Najiz will receive for one debt, and what is missing. */
export interface LegalCaseDetail {
  row: LegalRow;
  company: {
    legal_name: string;
    unified_number: string | null;
    owner_name: string;
    owner_id_type: 'national_id' | 'iqama' | null;
    /** Only the last four digits are ever sent to the browser. */
    owner_id_last4: string | null;
    owner_email: string;
    owner_phone: string;
    bank_name: string | null;
    iban: string | null;
  };
  debtor: {
    full_name: string;
    id_type: string;
    id_number: string;
    nationality: string | null;
    first_name: string | null;
    father_name: string | null;
    grandfather_name: string | null;
    family_name: string | null;
    phone: string | null;
  };
  note: {
    type: string;
    reference_number: string | null;
    issue_date: string | null;
    due_date: string | null;
    due_on_demand: boolean;
    issue_country: string | null;
    issue_city: string | null;
    face_amount: Money | null;
  };
  /** What is claimed (the remaining amount) and what was already received. */
  amounts: { claimed: Money; received: Money };
  files: Record<NajizFileKind, DocumentInfo | null>;
  approval: { approved_by_name: string; approved_at: string; contact_email: string; contact_phone: string } | null;
  /** The latest filing pack (5.1), if one was made. */
  pack: DocumentInfo | null;
  events: LegalEvent[];
}

/** Details the client can fill in from the case page. */
export interface NajizDetailsInput {
  company?: { owner_id_type: 'national_id' | 'iqama'; owner_id_number: string; unified_number: string };
  debtor?: { first_name: string; father_name?: string; grandfather_name?: string; family_name: string };
  note?: { issue_city: string; due_on_demand: boolean; due_date?: string | null };
}

export interface ApproveFilingInput {
  contact_email: string;
  contact_phone: string;
  /** The client agrees to the same pledge Najiz asks for. */
  pledge: true;
}

export type NajizRunStage = 'starting' | 'waiting_nafath' | 'working' | 'done' | 'stopped' | 'expired';
export type NajizCaseStep = 'waiting' | 'request_type' | 'requester' | 'debtor' | 'content' | 'sending' | 'sent' | 'checked' | 'stopped';

/** One sign-in to Najiz that files approved notes (5.4) or reads the status of filed requests (5.5). */
export interface NajizRun {
  id: string;
  kind: 'file' | 'status_check';
  stage: NajizRunStage;
  /** The two-digit number the owner chooses in the Nafath app. */
  nafath_number: string | null;
  nafath_expires_at: string | null;
  /** True when the number was also sent to the owner on WhatsApp (needs a template approved by Meta). */
  nafath_sent: boolean;
  owner_phone_last4: string;
  started_at: string;
  cases: {
    debt_id: string;
    full_name: string;
    ref_code: string;
    amount: Money;
    /** 'sending' on a finished run: "send" may have been pressed, so the note may be on Najiz. */
    step: NajizCaseStep;
    request_number: string | null;
    /** Status checks: the status read from Najiz, as Najiz writes it. */
    najiz_status?: string | null;
    circuit?: string | null;
  }[];
  /** Why the robot stopped, in plain words, when stage is 'stopped'. */
  stop_reason: 'unexpected_page' | 'captcha' | 'najiz_error' | 'details_differ' | 'company_not_found' | 'cancelled' | 'worker_lost' | null;
}

export interface LegalStatusInput {
  status: LegalStatus;
  najiz_request_number?: string;
  note?: string;
}

// ---------------------------------------------------------------- sign-up and onboarding (7.5)

/** The three plans on the website (Phase 7). */
export type PlanKey = 'follow_up' | 'legal' | 'najiz';
export type BillingPeriod = 'monthly' | 'yearly';

export interface SignUpInput {
  full_name: string;
  phone: string;
  email: string;
  password: string;
  /** Exactly as on the commercial registration. */
  legal_name: string;
  cr_number: string;
  plan: PlanKey;
  period: BillingPeriod;
  /** The person agreed to the terms of use (the API records which version and when). */
  accepted_terms: boolean;
}

export type OnboardingStep = 'company' | 'owner' | 'bank' | 'authorization' | 'whatsapp' | 'rules' | 'debtors';
export type OnboardingFileKind = 'cr' | 'establishment_contract' | 'iban_letter' | 'authorization';

export interface FileLite {
  name: string;
  size_bytes: string;
  uploaded_at: string;
}

/** Where a new company stands in setting up. Only the last four digits of the owner's ID ever reach the browser. */
export interface Onboarding {
  steps: { key: OnboardingStep; done: boolean; required: boolean }[];
  /** onboarding until the needed steps are done, then active. */
  status: 'onboarding' | 'active' | 'suspended' | 'closed';
  plan: PlanKey;
  period: BillingPeriod;
  /** Null once the company pays. */
  trial_ends_at: string | null;
  company: {
    legal_name: string;
    cr_number: string;
    trade_name: string | null;
    unified_number: string | null;
    sector: 'logistics' | 'labor_services' | 'construction' | 'other';
    activity: string | null;
    vat_number: string | null;
    cr_file: FileLite | null;
    contract_file: FileLite | null;
  };
  owner: { name: string; phone: string; email: string; id_type: 'national_id' | 'iqama' | null; id_last4: string | null };
  bank: { bank_name: string | null; iban: string | null; letter: FileLite | null };
  authorization: { file: FileLite | null; signed_at: string | null };
  debtors: number;
}

export type OnboardingInput =
  | { step: 'company'; trade_name: string; unified_number: string; sector: Onboarding['company']['sector']; activity: string; vat_number: string }
  | { step: 'owner'; name: string; id_type: 'national_id' | 'iqama'; id_number?: string; phone: string; email: string }
  | { step: 'bank'; bank_name: string; iban: string }
  | { step: 'rules' }
  | { step: 'debtors' };

/** The company's own WhatsApp number (Talos as a Meta Tech Provider, API 0013). */
export interface WhatsAppConnection {
  /** How the browser opens Meta's sign-up window: off (not offered), fake (development), meta. */
  setup: {
    mode: 'off' | 'fake' | 'meta'; app_id: string | null; config_id: string | null; api_version: string;
    /** Talos's WhatsApp for "Book a setup call": digits with the country code, or null. */
    support_whatsapp: string | null;
  };
  /** Owners and admins: what Talos fills into Meta's window (Meta's own field names). */
  prefill: WhatsAppPrefill | null;
  /** Where the company last stopped in Meta's window (last 7 days), until its own number works. */
  last_stop: WhatsAppStop & { at: string } | null;
  number: null | {
    display_phone: string;
    display_name: string;
    status: 'connecting' | 'active' | 'restricted' | 'disabled';
    name_status: 'pending' | 'approved' | 'declined' | 'unknown';
    quality_rating: 'green' | 'yellow' | 'red' | 'unknown' | null;
    messaging_limit: string | null;
    coexistence: boolean;
    connected_at: string | null;
    last_error: string | null;
    /** false: Talos's shared number (development and the pilot). */
    own: boolean;
  };
  templates: { total: number; approved: number; waiting: number; refused: { name: string; language: string; reason: string | null }[] };
}

export interface WhatsAppPrefill {
  business: {
    name: string;
    email: string;
    address?: { streetAddress1?: string; streetAddress2?: string; city?: string; zipPostal?: string; country: 'SA' };
    timezone: string;
  };
  phone: { displayName: string };
}

/** Meta's window was closed (cancelled), reported a problem (error) or could not open (blocked). */
export interface WhatsAppStop {
  outcome: 'cancelled' | 'error' | 'blocked';
  /** Meta's name for the screen, for example PHONE_NUMBER_VERIFICATION. */
  step: string | null;
  message: string | null;
}

/** What Meta's sign-up window returns to the browser, sent on to the API. */
export interface WhatsAppSignup {
  code: string;
  waba_id: string;
  phone_number_id: string;
  coexistence: boolean;
}

/** Who answers a debtor on WhatsApp, and whether staff can reply by hand now (1.15). */
export interface Conversation {
  /** The assistant answers (false: staff took over). */
  assistant: boolean;
  taken_over_at: string | null;
  taken_over_by: string | null;
  phone_id: string | null;
  /** Until when a reply by hand is allowed (24 hours after the person's last message). */
  window_closes_at: string | null;
  within_working_hours: boolean;
  working_hours: { start: string; end: string; days: number[]; timezone: string };
  /** The assistant's reply held outside working hours (1.11). */
  held: { id: string; body: string; created_at: string; ai_generated: boolean } | null;
  blocked:
    | null | 'window_closed' | 'outside_working_hours' | 'debtor_not_contactable' | 'not_configured'
    | 'setup_not_finished' | 'account_not_active' | 'no_authorization' | 'payment_needed' | 'trial_ended'
    | 'subscription_ended' | 'whatsapp_not_connected';
}
