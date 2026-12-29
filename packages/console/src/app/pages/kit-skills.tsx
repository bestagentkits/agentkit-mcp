import type { KitCatalog } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { outcomeUnknown } from '../api.js';
import { ChangeOutcome, FailureNotice } from '../components.js';
import { useChange, useConsole, useResource } from '../state.js';
import '../../styles/kit-skills.css';

export type Kit = KitCatalog['kits'][number];
type Skill = Kit['skills'][number];
type Choice = { kit?: string; identity?: string; enabled: boolean };
export const BUY = 'https://agentkit.best/vi#pricing';

// Public Core command identifiers can come through a child kit. They never grant access.
const coreCommands = new Set([
  'agent-browser',
  'agentkit',
  'ai-multimodal',
  'ask',
  'brainstorm',
  'bro',
  'codex-goal',
  'cook',
  'copywriting',
  'debug',
  'design',
  'docs',
  'docs-seeker',
  'dogfood',
  'enhance-ux-ax',
  'explain',
  'fix',
  'folder-context',
  'frontend-design',
  'git',
  'google-adk-python',
  'handoff',
  'hyperframes',
  'interview-docs',
  'journal',
  'mermaidjs-v11',
  'plan',
  'preview',
  'remotion',
  'research-prompt',
  'scout',
  'skill-creator',
  'sowat',
  'sumup',
  'tech-graph',
  'test',
  'ui-ux-pro-max',
  'vault',
  'watzup',
  'worktree',
]);

const slug = (skill: Skill) => skill.identity.slice('@agentkit/'.length).replace(/^ak-/, '');

/** Show only Core skills this person's kit directory actually contains. */
export function coreSkills(kits: Kit[]) {
  const entries = new Map<string, { kit: string; skill: Skill }>();
  for (const kit of kits) {
    for (const skill of kit.skills) {
      if (kit.kit !== 'core' && !coreCommands.has(slug(skill))) continue;
      const existing = entries.get(skill.identity);
      if (!existing || skill.ready || (!existing.skill.selected && skill.selected)) {
        entries.set(skill.identity, { kit: kit.kit, skill });
      }
    }
  }
  return [...entries.values()];
}

export function kitName(id: string) {
  return id.replaceAll('-', ' ').replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

/** The kit selection of this account. One instance serves the header, the kit list and the kit on show. */
export function useKitSkills(enabled: boolean, readOnly: boolean) {
  const { client } = useConsole();
  const resource = useResource(enabled ? () => client.get('GET /skills/kits') : null, [enabled]);
  const change = useChange<KitCatalog>();
  const [filter, setFilter] = useState('');
  const [saved, setSaved] = useState<KitCatalog>();
  const result = resource.result;
  const last = change.last?.result;
  const data = saved ?? (result?.ok ? result.data : undefined);
  const busy = resource.loading || !!change.busy;
  const disabled = readOnly || busy || !!(last && !last.ok && (outcomeUnknown(last) || last.code === 'conflict'));
  const refresh = () => {
    setSaved(undefined);
    change.clear();
    resource.reload();
  };
  const apply = async (label: string, choice: Choice) => {
    if (disabled || !data) return;
    const answer = await change.run(label, () =>
      client.patch('PATCH /skills/kits', {}, { revision: data.revision, ...choice }),
    );
    if (answer?.ok) setSaved(answer.data);
  };
  const off = result?.ok === false && result.status === 404 && result.code === 'kit_skills_unavailable';
  return { result, off, change, data, kits: data?.kits ?? [], busy, disabled, filter, setFilter, refresh, apply };
}

export type KitState = ReturnType<typeof useKitSkills>;

/** What is being checked, saved or refused, above whichever skills are on show. */
export function KitMessages({ state }: { state: KitState }) {
  const { busy, change, result, off, data, kits } = state;
  const skills = kits.flatMap((kit) => kit.skills);
  return (
    <>
      {busy && (
        <p class="meta" role="status">
          {change.busy ? 'Saving your selection…' : 'Checking your AgentKit purchases…'}
        </p>
      )}
      {result &&
        !result.ok &&
        (off ? <p class="meta">This gateway has AgentKit kits turned off.</p> : <FailureNotice failure={result} />)}
      {change.last && (
        <ChangeOutcome
          {...change.last}
          success={() => <>Selection saved. Refresh the skill list in your MCP client.</>}
        />
      )}
      {data && !kits.length && (
        <p class="notice">
          No kits are linked to this account. Already purchased? Sign in with the account you used at checkout.{' '}
          <a href={BUY} lang="vi" target="_blank" rel="noopener noreferrer">
            Mua ngay
          </a>
        </p>
      )}
      {skills.some((s) => s.selected && !s.ready) && (
        <p class="notice" role="status">
          Some skills still need verification. Refresh your MCP client’s skill list to continue, then check purchases
          again.
        </p>
      )}
    </>
  );
}

function SkillSwitch({ kit, skill, state }: { kit: string; skill: Skill; state: KitState }) {
  const name = `ak-${slug(skill)}`;
  const action = skill.selected ? 'Remove' : 'Install';
  return (
    <li class="kit-skill-row">
      <span class="kit-skill-name">{name}</span>
      {skill.selected && !skill.ready && <span class="kit-pending">Pending</span>}
      <input
        type="checkbox"
        role="switch"
        class="switch"
        checked={skill.selected}
        aria-checked={skill.selected}
        disabled={state.disabled}
        aria-label={`${name} from ${kitName(kit)}`}
        onChange={() => state.apply(`${action} ${name}`, { enabled: !skill.selected, kit, identity: skill.identity })}
      />
    </li>
  );
}

const matches = (name: string, filter: string) => name.includes(filter.trim().toLowerCase());

function KitSearch({ state }: { state: KitState }) {
  return (
    <label class="kit-search">
      Find a kit skill
      <input
        type="search"
        placeholder="Filter by skill name"
        value={state.filter}
        onInput={(e) => state.setFilter(e.currentTarget.value)}
      />
    </label>
  );
}

function InstallAll({ state }: { state: KitState }) {
  const skills = state.kits.flatMap((kit) => kit.skills);
  if (!skills.length) return null;
  const all = skills.every((skill) => skill.selected);
  return (
    <button
      type="button"
      disabled={state.disabled || all}
      onClick={() => state.apply('Install all AgentKit skills', { enabled: true })}
    >
      {all ? 'All selected' : 'Install all AgentKit skills'}
    </button>
  );
}

function KitActions({ kit: { kit, skills, state: access }, state }: { kit: Kit; state: KitState }) {
  if (access === 'renewal_required') {
    return (
      <a class="button" href={BUY} target="_blank" rel="noopener noreferrer">
        Renew access
      </a>
    );
  }
  if (access !== 'available') return null;
  const all = skills.every((s) => s.selected);
  const action = `${all ? 'Remove' : 'Install'} ${kitName(kit)} kit`;
  return (
    <button
      type="button"
      disabled={state.disabled}
      aria-label={action}
      onClick={() => state.apply(action, { kit, enabled: !all })}
    >
      {all ? 'Remove kit' : 'Install kit'}
    </button>
  );
}

/** One kit: how much of it is installed, and a switch for each skill. */
export function KitView({ kit: entry, state }: { kit: Kit; state: KitState }) {
  const { kit, skills: items, state: access } = entry;
  const title = `${kitName(kit)} kit`;
  const count = items.filter((s) => s.selected).length;
  const visible = items.filter((s) => matches(`ak-${slug(s)}`, state.filter));
  return (
    <section class="kit-skills" aria-label={title}>
      <div class="kit-head">
        <div>
          <h2>{title}</h2>
          {!!items.length && (
            <p class="meta">
              {count} of {items.length} skills installed. Every AI app you connect gets the same set.
            </p>
          )}
        </div>
        <span class="actions">
          <KitActions kit={entry} state={state} />
          <InstallAll state={state} />
        </span>
      </div>
      {!!items.length && (
        <progress class="kit-progress" max={items.length} value={count} aria-label={`Installed from ${title}`} />
      )}
      {access === 'unpublished' && <p class="meta">You own this kit. No skills are published for this gateway yet.</p>}
      {access === 'renewal_required' && <p class="meta">Renew this kit to access the available releases.</p>}
      {!!items.length && (
        <>
          <KitSearch state={state} />
          {visible.length ? (
            <ul class="kit-skills-list">
              {visible.map((skill) => (
                <SkillSwitch key={skill.identity} kit={kit} skill={skill} state={state} />
              ))}
            </ul>
          ) : (
            <p class="meta">No matching skills.</p>
          )}
        </>
      )}
    </section>
  );
}

/** The Core skills every kit shares; the ones not in the person's kits link to their guide. */
export function CoreView({ state }: { state: KitState }) {
  const own = state.kits.find((kit) => kit.kit === 'core');
  const { core, remaining } = coreSummary(state.kits);
  const rows = core.filter(({ skill }) => matches(`ak-${slug(skill)}`, state.filter));
  const guides = remaining.filter((name) => matches(`ak-${name}`, state.filter));
  return (
    <section class="kit-skills" aria-label="Built-in Skills · AgentKit Core">
      <div class="kit-head">
        <div>
          <h2>AgentKit Core</h2>
          <p class="meta">
            Core skills are shared across AgentKit kits.{' '}
            {state.data ? `${core.length} available through your kits.` : 'Check your purchases for access.'} Guide
            links open the public documentation.
          </p>
        </div>
        <span class="actions">
          {own && <KitActions kit={own} state={state} />}
          <InstallAll state={state} />
        </span>
      </div>
      <KitSearch state={state} />
      <ul class="kit-skills-list">
        {rows.map(({ kit, skill }) => (
          <SkillSwitch key={skill.identity} kit={kit} skill={skill} state={state} />
        ))}
        {guides.map((name) => (
          <li key={name} class="kit-skill-row">
            <span class="kit-skill-name">ak-{name}</span>
            <a
              href={`https://docs.agentkit.best/en/stable/kits/engineer/skills/${name}`}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`View guide for ak-${name}`}
            >
              View guide
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function coreSummary(kits: Kit[]) {
  const core = coreSkills(kits);
  const available = new Set(core.map(({ skill }) => slug(skill)));
  return { core, remaining: [...coreCommands].filter((name) => !available.has(name)) };
}
