import { indexDocuments, type IndexRound } from '../ai/documents.js';
import type { LlmClient } from '../ai/llm.js';
import type { FileStorage } from '../storage/storage.js';
import { retryWebhookEvents, type RetryRound } from './webhooks.js';
import { sendHeldReplies, type HeldRound } from '../agent/held.js';
import type pg from 'pg';
import type { Config } from '../config.js';
import type { WhatsAppSender } from '../whatsapp/client.js';
import { claimTasks, recoverStaleTasks, type Recovered } from './claim.js';
import { planTasks, type PlanResult } from './planner.js';
import { sendDailySummaries } from './summary.js';
import { runTask, type TaskOutcome } from './tasks.js';
import { runBilling, type BillingDeps, type BillingRound } from '../billing/billing.js';
import { runInvoices, type InvoiceRound } from '../billing/invoices.js';

export interface SchedulerDeps {
  /** API pool (talos_api, RLS applies): all work on client data. */
  pool: pg.Pool;
  /** Worker pool (talos_worker): only to find and claim work across clients. */
  workerPool: pg.Pool;
  config: Config;
  sender: WhatsAppSender | undefined;
  now: () => Date;
  log?: { info: (o: object, msg: string) => void; error: (o: object, msg: string) => void };
  /** Subscription payments (7.6): charges and billing notices, every round. Off when absent. */
  billing?: BillingDeps;
  /** The AI and file storage, to process WhatsApp messages whose webhook failed (1.12), as the API would. */
  llm?: LlmClient;
  storage?: FileStorage;
}

export interface TickResult {
  recovered: Recovered;
  /** Replies held outside working hours, sent now that hours started (1.11). */
  held?: HeldRound;
  /** Webhook events that failed or were never processed, tried again (1.12). */
  webhooks?: RetryRound;
  /** Client documents read for the assistant's answers (1.14). */
  documents?: IndexRound;
  planned?: PlanResult;
  ran: { id: string; type: string; outcome: TaskOutcome }[];
  summaries: number;
  billing?: BillingRound;
  invoices?: InvoiceRound;
}

/**
 * The scheduler. Each tick:
 *   1. puts back tasks a stopped worker left half done (never sending twice),
 *   2. plans next steps for debts that have none (every few minutes),
 *   3. takes due tasks and runs them one at a time,
 *   4. sends the daily summaries that are due,
 *   5. charges the subscriptions that are due and sends the billing notices,
 *   6. sends the replies held outside working hours, for companies now in working hours,
 *   7. tries again the webhook events that failed or were never processed,
 *   8. reads a few new client documents for the assistant's answers.
 *
 * Several workers can run at once: claiming uses SKIP LOCKED, planning takes
 * an advisory lock, and the database allows only one open reminder per debt.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopping = false;
  private lastPlan = 0;

  constructor(private readonly deps: SchedulerDeps) {}

  /** WhatsApp sending is set up, including the development redirect. */
  canSend(): boolean {
    const { config, sender } = this.deps;
    return Boolean(sender) && (config.NODE_ENV === 'production' || Boolean(config.WHATSAPP_DEV_REDIRECT_TO));
  }

  async tick(opts: { plan?: boolean } = {}): Promise<TickResult> {
    const { config, now } = this.deps;
    const recovered = await recoverStaleTasks(this.deps.workerPool, config.SCHEDULER_STALE_MINUTES);

    let planned: PlanResult | undefined;
    const due = now().getTime() - this.lastPlan >= config.SCHEDULER_PLAN_EVERY_SECONDS * 1000;
    if (opts.plan ?? due) {
      planned = await planTasks(this.deps);
      this.lastPlan = now().getTime();
    }

    const ran: TickResult['ran'] = [];
    const tasks = await claimTasks(this.deps.workerPool, {
      now: now(),
      limit: config.SCHEDULER_BATCH_SIZE,
      canSend: this.canSend(),
    });
    // One at a time, so a client's reminders go out in order and Meta's rate limits are respected.
    for (const task of tasks) {
      const outcome = await runTask(this.deps, task);
      ran.push({ id: task.id, type: task.task_type, outcome });
      if (outcome.status === 'failed') this.deps.log?.error({ task: task.id, type: task.task_type, outcome }, 'task failed');
    }

    const summaries = await sendDailySummaries(this.deps, config.DAILY_SUMMARY_TIME);
    const held = this.canSend() ? await sendHeldReplies(this.deps) : undefined;
    if (held && (held.sent || held.expired || held.failed)) this.deps.log?.info({ held }, 'scheduler: held replies');
    const billing = this.deps.billing ? await runBilling({ ...this.deps.billing, now }) : undefined;
    if (billing && (billing.charged || billing.recovered || billing.notices)) this.deps.log?.info({ billing }, 'scheduler: billing');
    const invoices = this.deps.billing ? await runInvoices({ ...this.deps.billing, now }) : undefined;
    if (invoices && (invoices.issued || invoices.sent)) this.deps.log?.info({ invoices }, 'scheduler: invoices');
    if (ran.length || summaries || recovered.requeued || recovered.closed || planned?.reminders || planned?.legal) {
      this.deps.log?.info({ recovered, planned, ran: ran.length, summaries }, `scheduler: ran ${ran.length} task(s)`);
    }
    const d = this.deps;
    const webhooks = await retryWebhookEvents({
      workerPool: d.workerPool,
      now,
      inbound: { pool: d.pool, workerPool: d.workerPool, config, sender: d.sender, llm: d.llm, now, storage: d.storage },
      billing: d.billing ? { ...d.billing, workerPool: d.workerPool } : undefined,
      log: d.log,
    });
    if (webhooks.tried) this.deps.log?.info({ webhooks }, 'scheduler: webhook events tried again');
    const documents = await indexDocuments({ pool: d.pool, workerPool: d.workerPool, llm: d.llm, storage: d.storage, now, log: d.log });
    if (documents.indexed || documents.failed) this.deps.log?.info({ documents }, 'scheduler: documents read');
    return { recovered, planned, ran, summaries, billing, invoices, held, webhooks, documents };
  }

  /** Run ticks until stop() is called. Errors are logged and the next tick tries again. */
  start(): void {
    const loop = async () => {
      if (this.stopping) return;
      this.running = this.tick()
        .then(() => undefined)
        .catch((err) => this.deps.log?.error({ err }, 'scheduler tick failed'));
      await this.running;
      if (!this.stopping) this.timer = setTimeout(loop, this.deps.config.SCHEDULER_POLL_SECONDS * 1000);
    };
    void loop();
  }

  /** Finish the task in progress, then stop. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }
}
