import cron from 'node-cron';
import type { AutomationRecord } from '@manus-next/shared';

export function isValidCron(expr: string): boolean {
  try {
    return typeof expr === 'string' && expr.trim().length > 0 && cron.validate(expr.trim());
  } catch {
    return false;
  }
}

/** Keeps node-cron jobs in sync with enabled AutomationRecords. */
export class AutomationScheduler {
  private jobs = new Map<string, { expr: string; task: cron.ScheduledTask }>();

  constructor(
    private readonly onTrigger: (automationId: string) => void,
    private readonly timezone?: string
  ) {}

  get scheduledIds(): string[] {
    return [...this.jobs.keys()];
  }

  sync(automations: AutomationRecord[]): void {
    const keep = new Set<string>();
    for (const a of automations) {
      if (a.enabled && isValidCron(a.cronExpression)) {
        keep.add(a.id);
        this.upsert(a);
      }
    }
    for (const id of [...this.jobs.keys()]) if (!keep.has(id)) this.unschedule(id);
  }

  upsert(a: AutomationRecord): void {
    const existing = this.jobs.get(a.id);
    if (!a.enabled || !isValidCron(a.cronExpression)) {
      this.unschedule(a.id);
      return;
    }
    if (existing && existing.expr === a.cronExpression) return;
    this.unschedule(a.id);
    const task = cron.schedule(a.cronExpression.trim(), () => this.onTrigger(a.id), {
      scheduled: true,
      ...(this.timezone ? { timezone: this.timezone } : {})
    });
    this.jobs.set(a.id, { expr: a.cronExpression, task });
  }

  unschedule(id: string): void {
    const j = this.jobs.get(id);
    if (j) {
      j.task.stop();
      this.jobs.delete(id);
    }
  }

  stopAll(): void {
    for (const id of [...this.jobs.keys()]) this.unschedule(id);
  }
}
