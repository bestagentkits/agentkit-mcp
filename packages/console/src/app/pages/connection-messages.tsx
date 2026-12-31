import type { ComponentChildren } from 'preact';
import { Status } from '../components.js';

/** A change's success line for the connection actions. */
export function connectionMessage(label: string, data: unknown): ComponentChildren {
  const body = data as {
    ok?: boolean;
    error?: string;
    message?: string;
    catalog?: Record<string, number>;
    connection?: { enabled?: boolean };
  };
  if (label === 'Test connection') {
    return body.ok ? (
      <>
        <Status tone="ok">test passed</Status> The upstream answered.
      </>
    ) : (
      <>
        <Status tone="error">test failed</Status> {body.error ?? 'unknown'}: {body.message ?? 'no detail'}
      </>
    );
  }
  if (label === 'Quarantine connection') {
    const held = (data as { held?: { tools?: number; items?: number } }).held ?? {};
    return (
      <>
        <Status tone="warn">quarantined</Status> {held.tools ?? 0} tools and {held.items ?? 0} resources or prompts are
        now held; auto-approval of new content is off. Approve each reviewed definition to release it.
      </>
    );
  }
  if (label === 'Turn MCP Apps views on' || label === 'Turn MCP Apps views off') {
    const on = label.endsWith('on');
    const catalog = body.catalog;
    return (
      <>
        <Status tone="ok">{on ? 'views on' : 'views off'}</Status>{' '}
        {catalog
          ? `${catalog.quarantined ?? 0} tools now wait for approval because their MCP Apps view link ${on ? 'joined' : 'left'} their fingerprint; review and approve them below.`
          : body.error
            ? `The setting is saved, but the refresh failed (${body.error}); refresh the catalog to apply it.`
            : 'The setting is saved. It takes effect if this gateway turns server views on.'}
      </>
    );
  }
  if (label === 'Refresh catalog') {
    const catalog = body.catalog ?? {};
    return (
      <>
        <Status tone="ok">catalog refreshed</Status> {catalog.total ?? 0} tools: {catalog.added ?? 0} added,{' '}
        {catalog.changed ?? 0} changed, {catalog.quarantined ?? 0} quarantined, {catalog.removed ?? 0} removed.
        {catalog.kept ? ` ${catalog.kept} changed compatibly and keep running as you approved them.` : null}
      </>
    );
  }
  if (label.startsWith('Always ask: every tool') || label.startsWith('Block: every tool')) {
    return (
      <>
        <Status tone="ok">done</Status> {label}. It applies from the next call.
      </>
    );
  }
  return (
    <>
      <Status tone="ok">{body.connection?.enabled ? 'enabled' : 'disabled'}</Status>{' '}
      {body.connection?.enabled
        ? 'Agents can reach this server again; test it to confirm it answers.'
        : 'Agents no longer see or call its tools. Nothing was deleted.'}
    </>
  );
}
