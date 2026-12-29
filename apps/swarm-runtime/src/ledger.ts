import { type AttemptRef, type Result, refuse, type SwarmError } from '@agentkit-mcp/swarm';
import type { RunPort } from './run-port.js';

export type CallOutcome = Parameters<RunPort['settleCall']>[2];
export type PaidCall = Omit<Parameters<RunPort['beginCall']>[1], 'callId'>;
interface CallRow {
  id: string;
  state: 'held' | 'sent' | 'closed';
  outcome: string | null;
}

/**
 * Remembers each paid call from before its reservation until its settlement has been delivered. An
 * open row this instance does not know was interrupted: if it was sent, its cost is unknown.
 */
export class CallLedger {
  private readonly live = new Set<string>();
  private readonly sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.sql = sql;
  }

  /** Reserve one paid request, a model call or a tool. After ok it counts as sent, whatever happens next. */
  async begin(
    run: RunPort,
    ref: AttemptRef,
    call: PaidCall,
    /** A Pi task owns one stable operation even when the selection phase is recovered. */
    operation?: `compact:${string}`,
  ): Promise<Result<{ callId: string }> | { ok: false; error: SwarmError; needTokens: number }> {
    for (let tries = 0; tries < 3; tries += 1) {
      const callId = operation ? `${operation}:${tries}` : crypto.randomUUID();
      this.rows();
      this.live.add(callId);
      this.sql.exec(`INSERT INTO swarm_call_log VALUES (?, 'held', NULL)`, callId);
      try {
        const granted = await run.beginCall(ref, { callId, ...call });
        if (!granted.ok) {
          this.forget(callId);
          return granted;
        }
        this.sql.exec(`UPDATE swarm_call_log SET state = 'sent' WHERE id = ?`, callId);
        return { ok: true, callId };
      } catch {
        // The reservation may exist although its answer was lost. Nothing was sent, so release it.
        await this.settle(run, ref, callId, { status: 'unsent' });
      }
    }
    return refuse('runtime_unavailable', 'The run could not be reached to reserve money');
  }

  async settle(run: RunPort, ref: AttemptRef, callId: string, outcome: CallOutcome): Promise<void> {
    this.close(callId, outcome);
    await this.deliver(run, ref);
  }

  /** Close what an earlier instance left open. Returns whether the run knows how every closed call ended. */
  async reconcile(run: RunPort, ref: AttemptRef): Promise<boolean> {
    for (const row of this.rows()) {
      if (row.state === 'closed' || this.live.has(row.id)) continue;
      this.close(row.id, row.state === 'sent' ? { status: 'unknown', cutOff: true } : { status: 'unsent' });
    }
    return this.deliver(run, ref);
  }

  private async deliver(run: RunPort, ref: AttemptRef): Promise<boolean> {
    for (const row of this.rows()) {
      if (row.state !== 'closed' || !row.outcome) continue;
      try {
        await run.settleCall(ref, row.id, JSON.parse(row.outcome) as CallOutcome);
      } catch {
        return false; // Kept, and delivered with the next settlement or heartbeat.
      }
      this.forget(row.id);
    }
    return true;
  }

  private close(callId: string, outcome: CallOutcome): void {
    this.sql.exec(
      `UPDATE swarm_call_log SET state = 'closed', outcome = ? WHERE id = ?`,
      JSON.stringify(outcome),
      callId,
    );
    this.live.delete(callId);
  }

  private forget(callId: string): void {
    this.sql.exec('DELETE FROM swarm_call_log WHERE id = ?', callId);
    this.live.delete(callId);
  }

  private rows(): CallRow[] {
    this.sql.exec('CREATE TABLE IF NOT EXISTS swarm_call_log (id TEXT PRIMARY KEY, state TEXT NOT NULL, outcome TEXT)');
    return this.sql.exec('SELECT * FROM swarm_call_log').toArray() as unknown as CallRow[];
  }
}
