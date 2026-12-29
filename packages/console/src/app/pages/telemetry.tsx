import type { TelemetryStatusView } from '@agentkit-mcp/core/console-api';
import { KeyValues, Locked, Panel, RefreshButton, Resource, Status, Time, useNow } from '../components.js';
import { codeLabel, holds } from '../format.js';
import { useConsole, useResource } from '../state.js';

const READ = 'observability:read';
type ExporterHealth = TelemetryStatusView['traces']['health'];

function ExporterRow({
  name,
  exporting,
  health,
  now,
}: {
  name: string;
  exporting: boolean;
  health: ExporterHealth;
  now: number;
}) {
  if (!exporting || !health) {
    return (
      <tr>
        <th scope="row">{name}</th>
        <td data-label="State">
          <Status tone="unknown">not exported</Status>
        </td>
        <td colSpan={3} class="meta">
          This signal is not sent to a collector.
        </td>
      </tr>
    );
  }
  const tone = health.dropping
    ? 'error'
    : health.lastFailureAt && !health.lastSuccessAt
      ? 'error'
      : health.lastSuccessAt
        ? 'ok'
        : 'unknown';
  const label = health.dropping
    ? 'dropping data'
    : health.lastSuccessAt
      ? 'delivering'
      : health.lastFailureAt
        ? 'failing'
        : 'no export yet';
  return (
    <tr>
      <th scope="row">{name}</th>
      <td data-label="State">
        <Status tone={tone}>{label}</Status>
      </td>
      <td data-label="Last delivery">
        <Time value={health.lastSuccessAt} now={now} />
      </td>
      <td data-label="Last failure">
        {health.lastFailureAt ? (
          <span title={health.lastFailureClass ?? undefined}>
            <Time value={health.lastFailureAt} now={now} /> {codeLabel(health.lastFailureClass)}
          </span>
        ) : (
          <span class="meta">none</span>
        )}
      </td>
      <td class="num" data-label="Queue">
        {Math.round(health.queuePressure * 100)}%
      </td>
    </tr>
  );
}

export function TelemetryPage() {
  const { client, session } = useConsole();
  const now = useNow();
  const read = holds(session.scopes, READ);
  const status = useResource(read ? () => client.get('GET /observability/telemetry') : null, [read], 60_000);
  if (!read) {
    return (
      <>
        <h1>Telemetry</h1>
        <Locked scope={READ} what="Telemetry exporter health" />
      </>
    );
  }
  return (
    <>
      <div class="panel-head">
        <h1>Telemetry</h1>
        <RefreshButton busy={status.loading} onClick={status.reload} />
      </div>
      <div class="flat">
        <Resource state={status} now={now} label="telemetry status">
          {(data, checkedAt) => (
            <>
              <Panel title="Collector" id="collector">
                <KeyValues
                  items={[
                    ['Local diagnostics', 'always on, independent of any collector'],
                    ['Collector host', data.collector ? <code>{data.collector.endpointHost}</code> : 'none configured'],
                    [
                      'Export headers',
                      data.collector ? (data.collector.headersConfigured ? 'configured' : 'none') : null,
                    ],
                    ['Checked', <Time value={checkedAt} now={now} />],
                  ]}
                />
                <p class="meta">
                  Exporter health is kept in memory by the process that answered (one Worker isolate or Node process),
                  so another process may report differently.
                </p>
              </Panel>
              <Panel title="Exporters" id="exporters">
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the wrapper scrolls; focus is how keyboards scroll it. */}
                <section class="table-wrap" aria-label="Exporter health" tabIndex={0}>
                  <table class="table-stack">
                    <caption>Exporter health by signal</caption>
                    <thead>
                      <tr>
                        <th scope="col">Signal</th>
                        <th scope="col">State</th>
                        <th scope="col">Last delivery</th>
                        <th scope="col">Last failure</th>
                        <th scope="col" class="num">
                          Queue
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <ExporterRow
                        name="Traces"
                        exporting={data.traces.exporting}
                        health={data.traces.health}
                        now={now}
                      />
                      <ExporterRow
                        name="Metrics"
                        exporting={data.metrics.exporting}
                        health={data.metrics.health}
                        now={now}
                      />
                      <ExporterRow name="Logs" exporting={data.logs.exporting} health={data.logs.health} now={now} />
                    </tbody>
                  </table>
                </section>
              </Panel>
              <Panel title="Local trace storage" id="local-traces">
                <KeyValues
                  items={[
                    ['Storing', data.localTraces.storing ? 'yes' : 'no'],
                    ['Success sample ratio', String(data.localTraces.successSampleRatio)],
                    ['Slow threshold', `${data.localTraces.slowThresholdMs} ms`],
                    ['Traces kept per owner', String(data.localTraces.maxTracesPerOwner)],
                    ['Retention', `${data.localTraces.retentionDays} days`],
                    [
                      'Failed writes',
                      data.localTraces.recording ? String(data.localTraces.recording.failed) : 'not recording',
                    ],
                  ]}
                />
              </Panel>
            </>
          )}
        </Resource>
      </div>
    </>
  );
}
