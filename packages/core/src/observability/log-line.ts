/**
 * The versioned structured stdout line (`log/v1`) the gateway writes when an operational step fails
 * (a scheduled step, a storage write, an upstream call). One JSON object per line, so Workers
 * Observability or a container log driver can index it. A line carries only fixed, gateway-chosen
 * vocabulary and server-issued ids: never an exception message, a stack, a payload, tool arguments
 * or results, a token, an email address or a subject. Adding a field is compatible; removing or
 * renaming one needs `log/v2`.
 */
export const LOG_SCHEMA = 'log/v1' as const;

export const LOG_SEVERITIES = ['info', 'warning', 'error'] as const;
export type LogSeverity = (typeof LOG_SEVERITIES)[number];

/** Operational outcome of the step the line is about. */
export type LogOutcome = 'error' | 'denied' | 'success';

/** Server-issued correlation ids a line may carry; each is null when the step has none. */
export interface LogCorrelation {
  requestId?: string | null;
  invocationId?: string | null;
  approvalId?: string | null;
  connectionId?: string | null;
  jobId?: string | null;
}

export interface LogEvent {
  severity: LogSeverity;
  /** Dotted gateway component, for example `gateway.scheduled`. */
  component: string;
  /** Snake-case name of what happened, for example `catalog_refresh_failed`. */
  event: string;
  outcome: LogOutcome;
  /** A fixed code naming the failure category; derived with {@link errorCodeOf} when an error is at hand. */
  errorCode?: string | null;
  /** The thrown value, read only for its class name and category, never its message. */
  error?: unknown;
  correlation?: LogCorrelation;
}

/** One line as written. */
export interface LogLine {
  schema: typeof LOG_SCHEMA;
  eventTime: string;
  ingestTime: string;
  severity: LogSeverity;
  component: string;
  event: string;
  outcome: LogOutcome;
  errorCode: string | null;
  /** The thrown value's class name when it is identifier-shaped, else `unknown`; null without an error. */
  errorClass: string | null;
  correlation: Required<LogCorrelation>;
}

/** Fixed vocabulary: a component or event outside it is written as `invalid`, never echoed. */
const COMPONENT = /^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){0,3}$/;
const EVENT = /^[a-z][a-z0-9_]{0,63}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
/** A class name: what the gateway logged before this line existed, never free text. */
const CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
/** Ids the gateway issues (UUIDs and similar); anything else is dropped rather than logged. */
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Failure categories read from a thrown value's class name. */
const CATEGORY_BY_CLASS: Readonly<Record<string, string>> = {
  AbortError: 'aborted',
  TimeoutError: 'timeout',
  TypeError: 'type_error',
  RangeError: 'range_error',
  SyntaxError: 'syntax_error',
  GatewayUnavailableError: 'gateway_unavailable',
  CredentialError: 'credential_error',
  AuditWriteError: 'audit_write_failed',
};

const className = (error: unknown): string | null => {
  if (error === undefined) return null;
  const name = error instanceof Error ? error.name : null;
  return name !== null && CLASS_NAME.test(name) ? name : 'unknown';
};

/** The fixed failure category of a thrown value: from its class name, else `internal_error`. */
export function errorCodeOf(error: unknown): string {
  const name = className(error);
  return (name !== null && CATEGORY_BY_CLASS[name]) || 'internal_error';
}

const id = (value: string | null | undefined): string | null =>
  typeof value === 'string' && ID.test(value) ? value : null;

/** The line for one event, at `now`. Every free-form input is checked against its fixed shape. */
export function logLine(event: LogEvent, now: number = Date.now()): LogLine {
  const at = new Date(now).toISOString();
  const errorClass = className(event.error);
  const code = event.errorCode ?? (event.error !== undefined ? errorCodeOf(event.error) : null);
  const correlation = event.correlation ?? {};
  return {
    schema: LOG_SCHEMA,
    eventTime: at,
    ingestTime: at,
    severity: (LOG_SEVERITIES as readonly string[]).includes(event.severity) ? event.severity : 'error',
    component: COMPONENT.test(event.component) ? event.component : 'invalid',
    event: EVENT.test(event.event) ? event.event : 'invalid',
    outcome: event.outcome,
    errorCode: code === null ? null : CODE.test(code) ? code : 'invalid',
    errorClass,
    correlation: {
      requestId: id(correlation.requestId),
      invocationId: id(correlation.invocationId),
      approvalId: id(correlation.approvalId),
      connectionId: id(correlation.connectionId),
      jobId: id(correlation.jobId),
    },
  };
}

/** Write one `log/v1` line to stdout or stderr by severity. Never throws. */
export function writeLog(event: LogEvent): void {
  try {
    const record = logLine(event);
    const line = JSON.stringify(record);
    if (event.severity === 'error') console.error(line);
    else if (event.severity === 'warning') console.warn(line);
    else console.log(line);
    logLineSink?.(record);
  } catch {
    // A log line must never fail the step that wrote it.
  }
}

/** Where every written line is also handed, process-wide: the OTLP logs exporter when it is on. */
let logLineSink: ((line: LogLine) => void) | undefined;

/**
 * Hand every line this process writes to `sink` as well as the console (OTLP logs export), or stop
 * with undefined. One slot per process or isolate: the most recently built app owns it. The sink
 * must not throw; a throw is swallowed like any other logging failure.
 */
export function setLogLineSink(sink: ((line: LogLine) => void) | undefined): void {
  logLineSink = sink;
}

/** Shorthand for the common case: an operational step of `component` failed with `error`. */
export function logFailure(component: string, event: string, error: unknown, correlation?: LogCorrelation): void {
  writeLog({ severity: 'error', component, event, outcome: 'error', error, correlation });
}
