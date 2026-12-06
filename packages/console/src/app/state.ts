import type { Capabilities } from '@agentkit-mcp/core/console-api';
import { createContext } from 'preact';
import { useCallback, useContext, useEffect, useRef, useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient, Failure, SessionView, Success } from './api.js';

export interface ConsoleContextValue {
  client: ConsoleClient;
  session: SessionView;
  /** The public capability document, when it could be read. */
  capabilities: Capabilities | undefined;
  /** Called when any request finds the session gone, so the shell returns to sign-in. */
  onSignedOut: () => void;
}

export const ConsoleContext = createContext<ConsoleContextValue | null>(null);

export function useConsole(): ConsoleContextValue {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error('useConsole outside ConsoleContext');
  return value;
}

export interface ResourceState<T> {
  /** The last answer, success or failure; undefined while the first request runs. */
  result: ApiResult<T> | undefined;
  /** The last success, kept while later attempts fail so the page can show it as stale. */
  last: Success<T> | undefined;
  loading: boolean;
  reload: () => void;
}

/**
 * Load one resource. `deps` restart it; `refreshMs` re-reads it on a timer while the page is
 * visible (never faster than every 30 seconds, so the per-owner query limits stay far away). Failed
 * reads are not retried automatically; the page offers a Retry button.
 */
export function useResource<T>(
  load: (() => Promise<ApiResult<T>>) | null,
  deps: readonly unknown[],
  refreshMs?: number,
): ResourceState<T> {
  const { onSignedOut } = useConsole();
  const [result, setResult] = useState<ApiResult<T> | undefined>(undefined);
  const [last, setLast] = useState<Success<T> | undefined>(undefined);
  const [loading, setLoading] = useState(load !== null);
  const generation = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  const run = useCallback(() => {
    const current = loadRef.current;
    if (!current) {
      setLoading(false);
      return;
    }
    const id = ++generation.current;
    setLoading(true);
    current().then((answer) => {
      if (id !== generation.current) return;
      setResult(answer);
      setLoading(false);
      if (answer.ok) setLast(answer);
      else if (answer.kind === 'signed_out') onSignedOut();
    });
  }, [onSignedOut]);

  useEffect(() => {
    setResult(undefined);
    setLast(undefined);
    run();
    return () => {
      generation.current++;
    };
  }, deps);

  useEffect(() => {
    if (!refreshMs) return;
    const every = Math.max(30_000, refreshMs);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') run();
    }, every);
    return () => window.clearInterval(timer);
  }, [refreshMs, run]);

  return { result, last, loading, reload: run };
}

/** A failed result, or undefined. */
export const failureOf = <T>(result: ApiResult<T> | undefined): Failure | undefined =>
  result && !result.ok ? result : undefined;
