import type * as z from 'zod/v4';
import { checkDefinition, type FunctionDefinition, type FunctionDefinitionInput } from '../../functions/model.js';
import type { StoredFunction, StoredVersion } from '../../functions/store.js';
import { functionRuntimeOf, runFunction } from './function-runner.js';
import type { DryStubBody } from './function-schemas.js';
import { type ApiContext, apiError } from './rest-helpers.js';

/**
 * A test run over the management API (ADR 0043): the source runs on the function runtime with a
 * broker that sends nothing. Each call the code makes is checked against the declared tools and
 * answered from the caller's stubs (`dry_run` without one), so a management token, which can never
 * invoke a tool, can still check a function's logic, typing and output before a person approves it.
 * Audited as `gateway.function.test` with the outcome and counts only.
 */
export async function testRun(
  c: ApiContext,
  saved: { fn: StoredFunction; version: StoredVersion } | null,
  definitionInput: FunctionDefinition | Omit<FunctionDefinitionInput, 'breaking' | 'expectedLatest'>,
  input: Record<string, unknown>,
  stubs: z.infer<typeof DryStubBody>[],
): Promise<Response> {
  const { gateway, principal } = c.var;
  let definition: FunctionDefinition;
  if (saved) definition = definitionInput as FunctionDefinition;
  else {
    const checked = checkDefinition(definitionInput);
    if (!checked.ok) return apiError(c, 400, checked.code, checked.message);
    definition = checked.definition;
  }
  const started = Date.now();
  const outcome = await runFunction(
    gateway,
    principal,
    { signal: c.req.raw.signal },
    { functionId: saved?.fn.id ?? '', version: saved?.version.version ?? 0, definition },
    input,
    { callId: crypto.randomUUID(), dry: { stubs } },
  );
  const durationMs = Date.now() - started;
  const runtime = functionRuntimeOf(gateway).id;
  await gateway.audit.record(principal, {
    action: 'gateway.function.test',
    outcome: outcome.status === 'completed' ? 'success' : 'error',
    ...(saved ? { target: `${saved.fn.id}@${saved.version.version}` } : {}),
    detail: {
      status: outcome.status,
      calls: outcome.calls.length,
      runtime,
      durationMs,
      ...(outcome.status === 'failed' ? { code: outcome.code } : {}),
    },
  });
  if (outcome.status === 'completed') {
    return c.json({ status: 'completed', runtime, output: outcome.output, calls: outcome.calls, durationMs });
  }
  const error =
    outcome.status === 'failed'
      ? { code: outcome.code, message: outcome.message }
      : { code: 'approval_required', message: 'A test run never waits for approval' };
  return c.json({ status: 'failed', runtime, error, calls: outcome.calls, durationMs });
}
