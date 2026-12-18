/**
 * What a host that runs Code Mode somewhere other than the request's thread needs (ADR 0042): the
 * interpreter run itself, its stop reasons, admission and call reports. The Node gateway uses it to
 * run each run on a worker thread of its own (`apps/node/src/sandbox-threads.ts`). Exported as
 * `@agentkit-mcp/core/codemode-host`.
 */
export { recordingBroker, SETTLE_GRACE_MS } from './call-recorder.js';
export { providedQuickJSWasm, provideQuickJSWasm } from './quickjs-loader.js';
export {
  CANCELLED,
  INTERPRETER_FAILED,
  type InterpreterOutcome,
  MEMORY_LIMIT,
  refusedOutcome,
  runInterpreter,
  TIMEOUT,
} from './quickjs-sandbox.js';
export { createRunAdmission, type RunAdmission, type RunOwner } from './run-admission.js';
export { codeRuntime, provideCodeRuntime } from './runtime-provider.js';
export type {
  Broker,
  BrokerAnswer,
  BrokerRequest,
  BrokerStop,
  CodeRuntime,
  SandboxLimits,
  SandboxOutcome,
  SandboxRun,
} from './sandbox-model.js';
