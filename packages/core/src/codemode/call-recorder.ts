import type { Broker, BrokerAnswer, SandboxCallReport } from './sandbox-model.js';

/** Longest wait, after a run stopped, for the calls it aborted to report how they ended. */
export const SETTLE_GRACE_MS = 1_000;

/**
 * Wraps a run's broker on the host side and keeps one report per call it receives, so a run that
 * stops (approval, timeout, call limit, cancellation) can still tell the caller which calls were
 * answered, which were held for approval and which were still in flight. Every answer is recorded,
 * including one that arrives after the run stopped, so a second call held for approval in the same
 * run is reported instead of being left unnamed in the person's inbox.
 */
export function recordingBroker(broker: Broker): {
  broker: Broker;
  /** The reports, after waiting up to `graceMs` for calls still in flight. */
  reports(graceMs: number): Promise<SandboxCallReport[]>;
} {
  const reports: SandboxCallReport[] = [];
  const inFlight = new Set<Promise<unknown>>();
  const record = (report: SandboxCallReport, answer: BrokerAnswer) => {
    if (answer.invocationId !== undefined) report.invocationId = answer.invocationId;
    if ('stop' in answer) {
      const approvalId = answer.stop.details?.approvalId;
      if (answer.stop.code === 'approval_required' && typeof approvalId === 'string') {
        report.status = 'approval_required';
        report.approvalId = approvalId;
      } else {
        report.status = 'error';
        report.code = answer.stop.code;
      }
    } else if (answer.ok) {
      report.status = 'ok';
    } else {
      report.status = 'error';
      report.code = answer.error.code;
    }
  };
  return {
    broker: {
      call(request, signal) {
        const report: SandboxCallReport = {
          index: request.index,
          server: request.server,
          tool: request.tool,
          status: 'unknown',
        };
        reports.push(report);
        const pending = broker.call(request, signal).then(
          (answer) => {
            record(report, answer);
            return answer;
          },
          (error: unknown) => {
            report.status = 'error';
            report.code = 'internal_error';
            throw error;
          },
        );
        const tracked = pending.catch(() => undefined).finally(() => inFlight.delete(tracked));
        inFlight.add(tracked);
        return pending;
      },
    },
    async reports(graceMs) {
      if (inFlight.size > 0 && graceMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(inFlight),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, graceMs);
          }),
        ]);
        clearTimeout(timer);
      }
      return reports.map((report) => ({ ...report })).sort((a, b) => a.index - b.index);
    },
  };
}
