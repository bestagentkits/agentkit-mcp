// Every request is checked again. A yes may be used for 5 seconds; no answer, a late one, an error or an
// answer of the wrong shape is a no, and a no is never remembered.
import type { PreviewAddress, PreviewRuntime, PreviewSession } from './runtime.js';

export const YES_MS = 5_000;
export const ANSWER_MS = 3_000;
const REMEMBERED = 1_000;

/** Null when there is no answer in time. */
export async function inTime<T>(work: () => Promise<T>, ms = ANSWER_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<null>((resolve) => {
        timer = setTimeout(resolve, ms, null);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class Access {
  private readonly yes = new Map<string, { until: number; session: PreviewSession }>();

  constructor(
    private readonly runtime: PreviewRuntime,
    private readonly now: () => number,
  ) {}

  async check(preview: PreviewAddress, session: string): Promise<PreviewSession | null> {
    const key = `${preview.label}\n${session}`;
    const known = this.yes.get(key);
    // Counted from when the question was asked, so a slow answer does not stretch the 5 seconds.
    const asked = this.now();
    if (known && asked < known.until) return known.session;
    this.yes.delete(key);
    const answer = await inTime(() => this.runtime.checkSession(preview, session));
    if (!answer || !Number.isInteger(answer.port) || answer.port < 1024 || answer.port > 65535) return null;
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(answer.capability)) return null;
    if (this.yes.size >= REMEMBERED) this.yes.clear();
    const found = { port: answer.port, capability: answer.capability };
    this.yes.set(key, { until: asked + YES_MS, session: found });
    return found;
  }
}
