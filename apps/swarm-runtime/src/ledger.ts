import { type AttemptRef, type Micros, type Result, refuse } from '@agentkit-mcp/swarm';
import type { RunPort } from './run-port.js';

export type CallOutcome = Parameters<RunPort['settleCall']>[2];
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

  /** Reserve one model request. After ok it counts as sent, whatever happens next. */
  async begin(run: RunPort, ref: AttemptRef, worstMicros: Micros): Promise<Result<{ callId: string }>> {
    for (let tries = 0; tries < 3; tries += 1) {
      const callId = crypto.randomUUID();
      this.rows();
      this.live.add(callId);
      this.sql.exec(`INSERT INTO swarm_call_log VALUES (?, 'held', NULL)`, callId);
      try {
        const granted = await run.beginCall(ref, { callId, kind: 'model', worstMicros });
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

  /** Close what an earlier instance left open. Returns how many answers were lost. */
  async reconcile(run: RunPort, ref: AttemptRef): Promise<number> {
    let lost = 0;
    for (const row of this.rows()) {
      if (row.state === 'closed' || this.live.has(row.id)) continue;
      if (row.state === 'sent') lost += 1;
      this.close(row.id, { status: row.state === 'sent' ? 'unknown' : 'unsent' });
    }
    await this.deliver(run, ref);
    return lost;
  }

  private async deliver(run: RunPort, ref: AttemptRef): Promise<void> {
    for (const row of this.rows()) {
      if (row.state !== 'closed' || !row.outcome) continue;
      try {
        await run.settleCall(ref, row.id, JSON.parse(row.outcome) as CallOutcome);
      } catch {
        return; // Kept, and delivered with the next settlement or heartbeat.
      }
      this.forget(row.id);
    }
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
