import type { Conversation,
  ApproveFilingInput, NajizUploadKind, LegalCaseDetail, LegalRow, LegalStatusInput, NajizDetailsInput, NajizRun,
  Approvals, DebtorDetail, DebtPage, DebtStatus, FollowUpRules, ImportReport, Me, NewDebtorInput, Notification, Summary,
  DocType, DocumentInfo, Task, Template, Totals, User, WaitingReminders,
  Onboarding,
  OnboardingFileKind,
  OnboardingInput,
  SignUpInput,
  Billing, BillingGateway, CardInput, CardResult, InvoiceDetailsInput, Invoices,
  WhatsAppConnection, WhatsAppSignup, WhatsAppStop, PlanKey, BillingPeriod, PlanChangeResult,
} from './types';

export interface DebtQuery {
  status?: DebtStatus;
  search?: string;
  limit?: number;
  offset?: number;
}

export type DisputeDecision =
  | { outcome: 'amount_correct'; note: string }
  | { outcome: 'debtor_right'; note: string; action: 'correct_amount' | 'close' | 'pause'; corrected_amount?: string };

export interface PaymentInput {
  amount: string;
  method: 'bank_transfer' | 'cash' | 'salary_deduction' | 'other';
  paid_at: string;
  note?: string;
}

/** Everything the screens read and do. Two implementations: the real API, and sample data for design review. */
export interface DataSource {
  readonly demo: boolean;

  // Login (before a user is known)
  login(email: string, password: string): Promise<void>;
  logout(): Promise<void>;
  forgotPassword(email: string): Promise<void>;
  checkResetLink(token: string): Promise<{ kind: 'reset' | 'invite'; fullName: string; email: string }>;
  resetPassword(token: string, password: string): Promise<void>;

  // Reading
  me(): Promise<Me>;

  // Sign-up and onboarding (7.5)
  /** Create the company and its owner's account, and log in. */
  signUp(input: SignUpInput): Promise<void>;
  onboarding(): Promise<Onboarding>;
  saveOnboarding(input: OnboardingInput): Promise<Onboarding>;
  uploadOnboardingFile(kind: OnboardingFileKind, file: File): Promise<Onboarding>;
  /** The authorization letter (Arabic and English, Word) for the owner to fill in, sign and stamp. */
  authorizationTemplateUrl(): string;
  /** The same letter with the company's details filled in (7.5c): owners and admins only. */
  authorizationLetterUrl(): string;
  totals(): Promise<Totals>;
  summary(): Promise<Summary>;
  debts(q: DebtQuery): Promise<DebtPage>;
  debtor(id: string): Promise<DebtorDetail>;
  debtTasks(debtId: string): Promise<Task[]>;
  approvals(): Promise<Approvals>;
  waitingReminders(): Promise<WaitingReminders>;
  notifications(): Promise<{ unread: number; items: Notification[] }>;
  rules(): Promise<FollowUpRules>;
  users(): Promise<User[]>;
  templates(): Promise<Template[]>;

  // Actions
  approveReminders(taskIds: string[] | 'all'): Promise<{ approved: number }>;
  approvePayment(id: string): Promise<void>;
  rejectPayment(id: string, reason: string): Promise<void>;
  resolveDispute(id: string, decision: DisputeDecision): Promise<{ debt_status: DebtStatus }>;
  sendReminder(debtId: string, purpose?: 'first_reminder' | 'follow_up' | 'final_notice'): Promise<void>;
  pauseDebt(debtId: string, reason: string, until?: string): Promise<void>;
  /** Who answers this debtor, and whether a reply by hand can go out now (1.15). */
  conversation(debtorId: string): Promise<Conversation>;
  /** Send a reply typed by staff; it takes the conversation over. */
  replyToDebtor(debtorId: string, text: string): Promise<void>;
  /** on = false: take over (the assistant stops answering); on = true: hand back. */
  setAssistant(debtorId: string, on: boolean): Promise<Conversation>;
  /** Send a reply held outside working hours now, edited or not (1.11). */
  sendHeldReply(id: string, text?: string): Promise<void>;
  /** Do not send a held reply. */
  dropHeldReply(id: string): Promise<void>;
  resumeDebt(debtId: string): Promise<void>;
  recordPayment(debtId: string, input: PaymentInput): Promise<void>;
  markRead(ids: string[] | 'all'): Promise<void>;
  updateRules(changes: Partial<FollowUpRules>): Promise<FollowUpRules>;
  addUser(input: { full_name: string; email: string; role: User['role'] }): Promise<User>;
  updateUser(id: string, changes: { role?: User['role']; is_active?: boolean }): Promise<User>;
  resendInvite(id: string): Promise<void>;
  addDebtor(input: NewDebtorInput): Promise<{ debtorId: string }>;

  // Documents per debtor and debt
  documents(debtorId: string): Promise<DocumentInfo[]>;
  uploadDocument(input: { debtorId: string; debtId?: string; docType: DocType; file: File }): Promise<DocumentInfo>;
  /** Where the browser downloads a document; null when there is no file to download (sample data). */
  documentUrl(id: string): string | null;

  // Excel import
  importTemplateUrl(): string;
  uploadImport(file: File): Promise<ImportReport>;
  confirmImport(id: string): Promise<ImportReport>;
  cancelImport(id: string): Promise<void>;

  // Billing (7.6): owners and admins
  billing(): Promise<Billing>;
  /** Sends the card straight to the payment provider (never to Talos). Returns the token and the bank's confirmation page. */
  tokenizeCard(gateway: BillingGateway, card: CardInput): Promise<{ token: string; verifyUrl: string }>;
  /** Saves the token before the cardholder goes to their bank. */
  saveCard(token: string): Promise<void>;
  /** Back from the bank: the card becomes the company's card, and a payment due now is taken. */
  confirmCard(token?: string): Promise<CardResult>;
  payNow(): Promise<{ payment: 'paid' | 'pending' }>;
  setCancel(cancel: boolean): Promise<{ ends_at: string | null }>;
  /** Change plan or period (7.7): now, at the renewal, or a bigger plan now paying the days left. */
  changePlan(plan: PlanKey, period: BillingPeriod): Promise<PlanChangeResult>;
  /** Tax invoices (7.8): the company's invoices and the details printed on them. */
  invoices(): Promise<Invoices>;
  saveInvoiceDetails(input: InvoiceDetailsInput): Promise<Invoices & { issued: number }>;
  /** Where to download an invoice, or null for sample data. */
  invoiceUrl(id: string, format: 'pdf' | 'xml'): string | null;

  // The company's own WhatsApp number (API 0013): everyone reads, owners and admins change
  whatsapp(): Promise<WhatsAppConnection>;
  connectWhatsApp(input: WhatsAppSignup): Promise<WhatsAppConnection>;
  retryWhatsApp(): Promise<WhatsAppConnection>;
  disconnectWhatsApp(): Promise<WhatsAppConnection>;
  /** Where Meta's window stopped: help for that step here, and a call from Talos's team. */
  recordWhatsAppStop(stop: WhatsAppStop): Promise<void>;

  // Legal and Najiz (Phase 5)
  legal(): Promise<LegalRow[]>;
  legalCase(debtId: string): Promise<LegalCaseDetail>;
  saveNajizDetails(debtId: string, input: NajizDetailsInput): Promise<void>;
  approveFiling(debtId: string, input: ApproveFilingInput): Promise<void>;
  /** Starts one Najiz sign-in that files the given approved debts. */
  startNajizRun(debtIds: string[], opts?: { checkedNotOnNajiz?: boolean }): Promise<NajizRun>;
  najizRun(id: string): Promise<NajizRun>;
  cancelNajizRun(id: string): Promise<void>;
  /** One Najiz sign-in that reads the status of every filed request (or only these debts). */
  startNajizCheck(debtIds?: string[]): Promise<NajizRun>;
  /** Upload a PDF Najiz needs: the company's papers, or the copy of this debt's note. */
  uploadLegalFile(debtId: string, kind: NajizUploadKind, file: File): Promise<void>;
  /** A status entered by hand (5.3), for example from a Najiz text message. */
  addLegalStatus(debtId: string, input: LegalStatusInput): Promise<void>;
  /** Make the filing pack PDF (5.1). Returns where to download it, or null for sample data. */
  makePack(debtId: string): Promise<{ url: string | null; notAttached: number }>;
  /** The promissory note template, a Word file with no letterhead (5.0b). */
  noteTemplateUrl(): string;
}

/** An error from the API, with the message to show and, for forms, the fields that failed. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: { field: string; message: string }[] = [],
    /** The facts that came with the refusal, such as the plan's limit (7.7). */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
