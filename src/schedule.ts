/**
 * The schedule: every so often, the new calls since the cursor are read from the dialer's
 * database, judged by the policy, and fetched - up to a batch per run and a budget per day.
 * The cursor is the call_time text (full precision) and the call_id of the last call taken, so a
 * run that stops halfway continues where it was, even among calls of the same second.
 */
import { formatCursor, parseCursor, type Cursor, type DialerDb } from './dialer.js';
import type { Importer } from './importer.js';
import { describe, type Logger } from './log.js';
import { judge, type Policy } from './policy.js';
import type { State } from './state.js';

export interface ScheduleOptions {
  workspaceId: string;
  batchLimit: number;
  dailyLimit: number;
  start: string;
  policy: Policy;
}

export interface RunReport {
  seen: number;
  taken: number;
  skipped: number;
  failed: number;
  cursor: string | null;
  budgetLeft: number;
}

export class Schedule {
  private running = false;
  /** The pass running now (or the last one); settled when it ends. */
  private current: Promise<unknown> = Promise.resolve();
  /** What the first pass waits for (the pass of the schedule this one replaces). */
  private after: Promise<unknown> = Promise.resolve();
  /** The last pass, for the status. */
  last: { at: Date; report: RunReport } | null = null;

  constructor(
    private readonly dialer: DialerDb,
    private readonly importer: Importer,
    private readonly state: State,
    private readonly options: ScheduleOptions,
    private readonly log: Logger,
  ) {}

  /** One pass over the new calls. Safe to call while a pass runs: the second one does nothing. */
  async runOnce(): Promise<RunReport | null> {
    if (this.running) return null;
    this.running = true;
    const pass = this.pass();
    this.current = pass;
    try {
      return await pass;
    } finally {
      this.running = false;
    }
  }

  /**
   * Settles when no pass of this schedule runs or is about to: the one waited for at the start,
   * then the one running. A schedule that replaces this one waits for it, so two passes never
   * start from the same cursor.
   */
  async idle(): Promise<void> {
    await this.after.catch(() => {});
    await this.current.catch(() => {});
  }

  private async pass(): Promise<RunReport> {
    const stored = await this.state.cursor('schedule');
    const cursor: Cursor = stored != null ? parseCursor(stored) : { time: this.options.start, id: '' };
    const cursorText = formatCursor(cursor);
    const today = await this.state.importedToday();
    const budget = Math.max(0, this.options.dailyLimit - today);
    const report: RunReport = {
      seen: 0,
      taken: 0,
      skipped: 0,
      failed: 0,
      cursor: cursorText,
      budgetLeft: budget,
    };
    if (budget === 0) {
      this.last = { at: new Date(), report };
      this.log.info('daily budget used up; waiting for tomorrow', {
        imported: today,
        limit: this.options.dailyLimit,
      });
      return report;
    }
    let calls;
    try {
      calls = await this.dialer.callsSince(cursor, this.options.batchLimit);
    } catch (error) {
      this.log.error('the dialer’s database did not answer', { error: describe(error) });
      return report;
    }
    report.seen = calls.length;
    let last = cursor;
    for (const call of calls) {
      if (report.taken >= budget) break;
      const verdict = judge(call, this.options.policy);
      if (!verdict.take) {
        report.skipped += 1;
        this.log.debug('call left out', { call: call.crtObjectId, reason: verdict.reason });
      } else {
        const outcome = await this.importer.run({
          externalId: call.crtObjectId,
          workspaceId: this.options.workspaceId,
          requestedBy: 'schedule',
          details: call,
        });
        if (outcome.ok) report.taken += 1;
        else {
          report.failed += 1;
          if (outcome.retry) break; // the dialer is down: stop here, the cursor stays before this call
        }
      }
      // The calls come in the cursor's order (call_time, call_id): this one is the new cursor.
      if (call.callTime) last = { time: call.callTime, id: call.callId };
    }
    const lastText = formatCursor(last);
    if (lastText !== cursorText) {
      await this.state.setCursor('schedule', lastText);
      report.cursor = lastText;
    }
    report.budgetLeft = budget - report.taken;
    this.log.info('schedule ran', { ...report });
    this.last = { at: new Date(), report };
    return report;
  }

  /**
   * Runs a pass now (once `after` has settled) and then every `everyMs`, until stop is called.
   * Stopping ends the timer; a pass already running finishes (see idle).
   */
  start(everyMs: number, after: Promise<unknown> = Promise.resolve()): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    this.after = after;
    let first = true;
    const tick = async () => {
      if (first) {
        first = false;
        await after.catch(() => {});
      }
      if (stopped) return;
      try {
        await this.runOnce();
      } catch (error) {
        this.log.error('schedule pass failed', { error: describe(error) });
      }
      if (!stopped) timer = setTimeout(tick, everyMs);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }
}
