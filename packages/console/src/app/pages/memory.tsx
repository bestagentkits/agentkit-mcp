/**
 * Memory (ADR 0089): what the owner's agents kept from chats. The owner reads it, deletes it, and
 * approves a skill that waits. Everything an agent wrote is shown as plain text.
 */
import type { MemoryFactView as Fact, SavedSkillView as Skill } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient } from '../api.js';
import { ChangeOutcome, Locked, RefreshButton, Time, useNow } from '../components.js';
import { Dismissable } from '../dismiss.js';
import { holds } from '../format.js';
import { outageOf, Section } from '../outage.js';
import { href, navigate } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useChange, useConsole, useResource } from '../state.js';

export const MEMORY = '/memory';

/** Every fact matching `q`: one owner keeps a few hundred at most, so the page reads them all. */
export async function readFacts(client: ConsoleClient, q: string): Promise<ApiResult<Fact[]>> {
  const items: Fact[] = [];
  let offset = 0;
  for (;;) {
    const page = await client.get('GET /memory/facts', {}, { q, limit: 100, offset });
    if (!page.ok) return page;
    items.push(...page.data.items);
    if (page.data.nextOffset === null) return { ...page, data: items };
    offset = page.data.nextOffset;
  }
}

/** The client that saved something, by its name when it has a readable one. */
export function savedBy(client: string): string {
  return /[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{24,}/i.test(client) ? 'one of your agents' : client;
}

/** Skills that wait for the owner come first, then by name. */
export function waitingFirst(skills: readonly Skill[]): Skill[] {
  return [...skills].sort((a, b) => Number(!a.waiting) - Number(!b.waiting) || a.name.localeCompare(b.name));
}

export function MemoryPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const manage = holds(session.scopes, 'mcp:manage');
  const readOnly = holds(session.scopes, 'mcp:invoke');
  const q = query.get('q') ?? '';
  const now = useNow();
  const skills = useResource(manage ? () => client.get('GET /memory/skills') : null, [manage]);
  const facts = useResource(manage ? () => readFacts(client, q) : null, [manage, q]);
  const shell = useShellData();
  const change = useChange();
  if (!manage)
    return (
      <>
        <h1>Memory</h1>
        <Locked scope="mcp:manage" what="What your agents remember" />
      </>
    );
  const reload = () => {
    skills.reload();
    facts.reload();
    // Home and the sidebar count what waits from their own read.
    shell.savedSkills.reload();
  };
  const off = [skills.result, facts.result].some((r) => r && !r.ok && r.code === 'memory_unavailable');
  const outage = outageOf([skills, facts]);
  const act: Act = async (label, send) => {
    if (await change.run(label, send)) reload();
  };
  const locked = readOnly || !!change.busy;
  return (
    <>
      <div class="panel-head">
        <h1>Memory</h1>
        <RefreshButton busy={skills.loading || facts.loading} onClick={reload} />
      </div>
      {off ? (
        <p class="notice">Memory is turned off on this gateway. The operator can set GATEWAY_MEMORY_ENABLED.</p>
      ) : (
        <>
          <p>
            What your agents keep from chats, so you do not have to say it twice. Delete anything you do not want kept.
          </p>
          {readOnly && (
            <p class="notice notice-warn">
              Read only. To approve or delete, sign in with mcp:manage without mcp:invoke.
            </p>
          )}
          {change.last && <ChangeOutcome {...change.last} success={() => <>{change.last?.label}: done.</>} />}
          {outage.notices}
          <section class="panel" aria-labelledby="saved-skills">
            <h2 id="saved-skills">Skills saved from chat</h2>
            <Section outage={outage} state={skills} now={now} label="saved skills">
              {(data) => <SavedSkills skills={data.items} now={now} locked={locked} act={act} />}
            </Section>
          </section>
          <section class="panel" aria-labelledby="remembered">
            <h2 id="remembered">Remembered facts</h2>
            <form
              class="filters"
              onSubmit={(e) => {
                e.preventDefault();
                const form = new FormData(e.currentTarget);
                navigate(href(MEMORY, { q: String(form.get('q')).trim() }));
              }}
            >
              <label class="field">
                Find a fact
                <input name="q" type="search" value={q} maxLength={200} placeholder="A word it contains" />
              </label>
              <button type="submit">Search</button>
              {q ? <a href={href(MEMORY)}>Clear search</a> : null}
            </form>
            <Section outage={outage} state={facts} now={now} label="remembered facts">
              {(data) => <Facts facts={data} searched={q !== ''} now={now} locked={locked} act={act} />}
            </Section>
          </section>
        </>
      )}
    </>
  );
}

type Act = (label: string, send: () => Promise<ApiResult<unknown>>) => Promise<void>;
interface ListProps {
  now: number;
  locked: boolean;
  act: Act;
}

/** The question asked before something is deleted for good. */
function Confirm({
  question,
  locked,
  onCancel,
  onConfirm,
}: {
  question: string;
  locked: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dismissable tag="div" class="notice notice-warn" onDismiss={onCancel}>
      {question}
      <div class="filters">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" disabled={locked} onClick={onConfirm}>
          Delete for good
        </button>
      </div>
    </Dismissable>
  );
}

function SavedSkills({ skills, now, locked, act }: ListProps & { skills: readonly Skill[] }) {
  const { client } = useConsole();
  const [asked, setAsked] = useState<string | null>(null);
  if (!skills.length) {
    return (
      <p class="empty-state">
        No skills saved yet. Ask your agent, for example: “Save how I like the weekly report as a skill.”
      </p>
    );
  }
  return (
    <ul class="rows library-rows">
      {waitingFirst(skills).map((skill) => {
        const { name, active, waiting, revision } = skill;
        const latest = waiting ?? active;
        if (!latest) return null;
        return (
          <li key={name}>
            <div class="row-main">
              <h3 class="row-title">{name}</h3>
              <p class="row-sub">
                {waiting ? (active ? 'A new version waits for you' : 'Waits for your approval') : 'In use'} · saved by{' '}
                {savedBy(latest.savedBy)} · <Time value={latest.savedAt} now={now} />
              </p>
              <p class="row-sub">{latest.description}</p>
            </div>
            {waiting ? (
              <details open>
                <summary>{active ? 'The new version' : 'What it tells your agents'}</summary>
                <pre>{waiting.instructions}</pre>
              </details>
            ) : null}
            {active ? (
              <details>
                <summary>{waiting ? 'The version in use now' : 'What it tells your agents'}</summary>
                {waiting ? <p>{active.description}</p> : null}
                <pre>{active.instructions}</pre>
              </details>
            ) : null}
            <div class="filters">
              {waiting ? (
                <button
                  type="button"
                  class="button-primary"
                  disabled={locked}
                  aria-label={`Approve ${name}`}
                  onClick={() =>
                    act(`Approve ${name}`, () =>
                      client.post('POST /memory/skills/{name}/approve', { name }, { revision }),
                    )
                  }
                >
                  Approve
                </button>
              ) : null}
              {waiting && active ? (
                <button
                  type="button"
                  disabled={locked}
                  aria-label={`Discard the new version of ${name}`}
                  onClick={() =>
                    act(`Discard the new version of ${name}`, () =>
                      client.del('DELETE /memory/skills/{name}', { name }, { revision, waiting: 'true' }),
                    )
                  }
                >
                  Discard new version
                </button>
              ) : null}
              <button type="button" disabled={locked} aria-label={`Delete ${name}`} onClick={() => setAsked(name)}>
                Delete
              </button>
            </div>
            {asked === name && (
              <Confirm
                question={`Delete the skill ${name}? Your agents stop seeing it.`}
                locked={locked}
                onCancel={() => setAsked(null)}
                onConfirm={() => {
                  setAsked(null);
                  act(`Delete ${name}`, () => client.del('DELETE /memory/skills/{name}', { name }, { revision }));
                }}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Facts({ facts, searched, now, locked, act }: ListProps & { facts: readonly Fact[]; searched: boolean }) {
  const { client } = useConsole();
  const [asked, setAsked] = useState<string | null>(null);
  if (!facts.length) {
    return (
      <p class="empty-state">
        {searched
          ? 'No remembered fact matches this search.'
          : 'Nothing remembered yet. Tell your agent, for example: “Remember that we send invoices on the 5th.”'}
      </p>
    );
  }
  return (
    <>
      <p class="meta">
        {facts.length} {facts.length === 1 ? 'fact' : 'facts'}, newest first
      </p>
      <ul class="rows library-rows">
        {facts.map((fact) => (
          <li key={fact.id}>
            <div class="row-main">
              <p class="row-title">{fact.text}</p>
              <p class="row-sub">
                Saved by {savedBy(fact.savedBy)} · <Time value={fact.savedAt} now={now} />
              </p>
            </div>
            <button
              type="button"
              disabled={locked}
              aria-label={`Delete: ${fact.text.slice(0, 80)}`}
              onClick={() => setAsked(fact.id)}
            >
              Delete
            </button>
            {asked === fact.id && (
              <Confirm
                question="Delete this fact? Your agents will no longer know it."
                locked={locked}
                onCancel={() => setAsked(null)}
                onConfirm={() => {
                  setAsked(null);
                  act('Delete the fact', () => client.del('DELETE /memory/facts/{factId}', { factId: fact.id }));
                }}
              />
            )}
          </li>
        ))}
      </ul>
    </>
  );
}
