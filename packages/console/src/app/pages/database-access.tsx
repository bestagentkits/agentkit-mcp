import '../../styles/database-setup.css';
import { useState } from 'preact/hooks';
import { ChangeOutcome, Panel, Resource, Status, useNow } from '../components.js';
import {
  accessOf,
  askFirst,
  asksBefore,
  changeAccess,
  FULL_WARNING,
  type Level,
  levelsOf,
  levelText,
  type TurnedOn,
  writeTools,
} from '../database-access.js';
import { safeExternalUrl } from '../links.js';
import { href } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import type { DatabaseContext } from './databases.js';
import { usePolicies } from './exposure.js';

const LEVELS: Level[] = ['full', 'write', 'read'];

export function AccessLevels({
  engine,
  value,
  available,
  unavailable,
  onChange,
}: {
  engine: string | undefined;
  value: Level;
  available: Level[];
  /** Why a level is greyed out. */
  unavailable: string;
  onChange: (level: Level) => void;
}) {
  return (
    <fieldset class="db-levels">
      <legend>Choose an access level</legend>
      {LEVELS.filter((level) => !(engine === 'sqlite' && level === 'write')).map((level) => {
        const { title, detail } = levelText(level, engine);
        const off = !available.includes(level);
        return (
          <label key={level} class="db-level">
            <input
              type="radio"
              name="db-access-level"
              value={level}
              checked={value === level}
              disabled={off}
              onChange={() => onChange(level)}
            />
            <span>
              <strong>{title}</strong>
              <span class="meta">{off ? unavailable : detail}</span>
            </span>
          </label>
        );
      })}
      {value === 'full' && engine !== 'sqlite' && <p class="notice notice-warn">{FULL_WARNING}</p>}
      {value !== 'read' && engine !== 'sqlite' && (
        <p class="meta">A read-only database login blocks changes whatever you choose here.</p>
      )}
    </fieldset>
  );
}

/** The one switch for approvals on changes, with what the account already does on its own. */
export function AskFirst({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  const { client } = useConsole();
  const permissions = useResource(() => client.get('GET /permissions', {}), []);
  const mode = permissions.last?.data.mode;
  return (
    <div>
      <label class="field field-check db-ask">
        <input type="checkbox" checked={checked} onChange={(event) => onChange(event.currentTarget.checked)} />
        Ask me before any change
      </label>
      {mode !== undefined && mode !== 'allow_all' && (
        <p class="meta">Your permission mode already asks you before changes. Ticking this keeps it that way.</p>
      )}
    </div>
  );
}

const RESULTS: Record<TurnedOn, string> = {
  on: 'Saved. It applies from the next call.',
  off: 'Saved, but some queries are still off. Approve them in the query list.',
  empty: 'Saved, but the queries could not be loaded. Refresh the catalog, then approve them.',
  unasked: 'Saved, but “ask me first” could not be set up, so changes stay off. Try again.',
};

/** What agents can do with a saved direct connection, and whether they ask before changing it. */
export function DatabaseAccess({ connection, details, reload }: DatabaseContext) {
  const { client } = useConsole();
  const now = useNow();
  const { id } = connection;
  const tools = details.tools ?? [];
  const current = accessOf(tools);
  const policies = usePolicies(true);
  const permissions = useResource(() => client.get('GET /permissions', {}), []);
  const change = useChange<TurnedOn>();
  const [picked, setPicked] = useState<Level>();
  const [wantsAsk, setWantsAsk] = useState(false);
  const level = picked ?? current;
  const sqlite = details.engine === 'sqlite';
  const writes = level !== 'read' && !sqlite;
  const busy = change.busy !== null;
  return (
    <Panel
      title="What agents can do"
      id="database-access"
      actions={
        <Status tone={current === 'read' || sqlite ? 'ok' : 'warn'}>{levelText(current, details.engine).title}</Status>
      }
    >
      <Resource state={policies} now={now} label="your rules">
        {(rules) => {
          const asking = asksBefore(rules.items, id, writeTools(tools));
          const ask = writes && (asking || wantsAsk);
          const changed = level !== current;
          const dirty = changed || (ask && !asking);
          const settings = safeExternalUrl(permissions.last?.data.settingsUrl);
          async function save() {
            if (!dirty || busy || !details.revision) return;
            const result = await change.run('Change access', async () => {
              if (changed)
                return changeAccess(client, id, {
                  revision: details.revision as string,
                  access: level,
                  ask,
                  before: tools,
                });
              const asked = await askFirst(client, id, tools);
              return { ok: true, data: asked ? 'on' : 'unasked', status: 200, receivedAt: Date.now() };
            });
            if (!result) return;
            if (result.ok) {
              setPicked(undefined);
              setWantsAsk(false);
            }
            policies.reload();
            reload();
          }
          return (
            <form
              aria-label="Database access"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <fieldset class="db-setup-fields" disabled={busy}>
                <AccessLevels
                  engine={details.engine}
                  value={level}
                  available={levelsOf(details)}
                  unavailable={
                    details.tenantField
                      ? 'This connection keeps to one tenant. Connect again with all rows.'
                      : 'This connection only runs saved lookups.'
                  }
                  onChange={setPicked}
                />
                {changed && current === 'full' && (
                  <p class="meta">Every table stays shared. To pick tables again, connect the database again.</p>
                )}
                {changed && level === 'full' && !details.allTables && (
                  <p class="meta">This replaces your table choices and saved lookups with every table.</p>
                )}
                {writes &&
                  (asking ? (
                    <p class="db-ask-on">
                      <Status tone="ok">Asks you before any change</Status>{' '}
                      {settings ? (
                        <a href={settings} target="_blank" rel="noopener noreferrer">
                          Turn this off on your account page
                        </a>
                      ) : (
                        <a href={href('/settings/permission')}>See Permission mode to turn this off</a>
                      )}
                    </p>
                  ) : (
                    <AskFirst checked={wantsAsk} onChange={setWantsAsk} />
                  ))}
                <div class="actions">
                  <button type="submit" class="primary" disabled={!dirty} aria-busy={busy}>
                    {busy ? 'Saving…' : 'Save access'}
                  </button>
                </div>
              </fieldset>
            </form>
          );
        }}
      </Resource>
      {change.last && <ChangeOutcome {...change.last} success={(data) => RESULTS[data]} />}
    </Panel>
  );
}
