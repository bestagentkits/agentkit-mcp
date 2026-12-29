import type { KitCatalog } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { outcomeUnknown } from '../api.js';
import { ChangeOutcome, FailureNotice, Status } from '../components.js';
import { useChange, useConsole, useResource } from '../state.js';
import '../../styles/kit-skills.css';

type Kit = KitCatalog['kits'][number];
type Skill = Kit['skills'][number];
type Choice = { kit?: string; identity?: string; enabled: boolean };
const BUY = 'https://agentkit.best/vi#pricing';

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

function kitName(id: string) {
  return id.replaceAll('-', ' ').replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

export function KitSkills({ readOnly }: { readOnly: boolean }) {
  const { client } = useConsole();
  const resource = useResource(() => client.get('GET /skills/kits'), []);
  const change = useChange<KitCatalog>();
  const [filter, setFilter] = useState('');
  const [saved, setSaved] = useState<KitCatalog>();
  const result = resource.result;
  const last = change.last?.result;
  const data = saved ?? (result?.ok ? result.data : undefined);
  const kits = data?.kits ?? [];
  const skills = kits.flatMap((kit) => kit.skills);
  const core = coreSkills(kits);
  const available = new Set(core.map(({ skill }) => slug(skill)));
  const remaining = [...coreCommands].filter((name) => !available.has(name));
  const selected = skills.filter((s) => s.selected).length;
  const pending = skills.some((s) => s.selected && !s.ready);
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
  const row = (kit: string, skill: Skill) => {
    const name = `ak-${slug(skill)}`;
    const action = skill.selected ? 'Remove' : 'Install';
    return (
      <li key={skill.identity} class="kit-skill-row">
        <span>{name}</span>
        {skill.selected && <Status tone={skill.ready ? 'ok' : 'warn'}>{skill.ready ? 'Ready' : 'Pending'}</Status>}
        <button
          type="button"
          disabled={disabled}
          aria-label={`${action} ${name} from ${kitName(kit)}`}
          onClick={() => apply(`${action} ${name}`, { enabled: !skill.selected, kit, identity: skill.identity })}
        >
          {action}
        </button>
      </li>
    );
  };
  return (
    <section class="panel kit-skills" aria-labelledby="kit-skills-title">
      <div class="panel-head">
        <h2 id="kit-skills-title">AgentKit skills</h2>
        <button type="button" disabled={busy} onClick={refresh}>
          Check purchases
        </button>
        {data && !kits.length && (
          <a class="button-primary" href={BUY} lang="vi" target="_blank" rel="noopener noreferrer">
            Mua ngay
          </a>
        )}
        {!!skills.length && (
          <button
            type="button"
            class="primary"
            disabled={disabled || selected === skills.length}
            onClick={() => apply('Install all AgentKit skills', { enabled: true })}
          >
            {selected === skills.length ? 'All selected' : 'Install all AgentKit skills'}
          </button>
        )}
      </div>
      {busy && (
        <p class="meta" role="status">
          {change.busy ? 'Saving your selection…' : 'Checking your AgentKit purchases…'}
        </p>
      )}
      {result &&
        !result.ok &&
        (result.status === 404 && result.code === 'kit_skills_unavailable' ? (
          <p class="meta">This gateway has AgentKit kits turned off.</p>
        ) : (
          <FailureNotice failure={result} />
        ))}
      {change.last && (
        <ChangeOutcome
          {...change.last}
          success={() => <>Selection saved. Refresh the skill list in your MCP client.</>}
        />
      )}
      {data && !kits.length && (
        <p>No kits are linked to this account. Already purchased? Sign in with the account you used at checkout.</p>
      )}
      {!!skills.length && (
        <>
          <p class="meta">
            {selected} of {skills.length} selected. Install a whole kit or open it to choose individual skills.
          </p>
          {pending && (
            <p class="notice" role="status">
              Some skills still need verification. Refresh your MCP client’s skill list to continue, then check
              purchases again.
            </p>
          )}
          <label class="kit-search">
            Find a kit skill
            <input
              type="search"
              placeholder="Filter by skill name"
              value={filter}
              onInput={(e) => setFilter(e.currentTarget.value)}
            />
          </label>
        </>
      )}
      {kits.map(({ kit, skills: items, state }) => {
        const title = kitName(kit);
        const count = items.filter((s) => s.selected).length;
        const all = count === items.length;
        const visible = items.filter((s) => `ak-${slug(s)}`.includes(filter.trim().toLowerCase()));
        const action = `${all ? 'Remove' : 'Install'} ${title} kit`;
        return (
          <section class="kit-section" key={kit} aria-label={`${title} kit`}>
            <div class="kit-summary">
              <h3>{title}</h3>
              {state === 'available' && (
                <>
                  <span class="meta">
                    {count} of {items.length} selected
                  </span>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={action}
                    onClick={() => apply(action, { kit, enabled: !all })}
                  >
                    {all ? 'Remove kit' : 'Install kit'}
                  </button>
                </>
              )}
              {state === 'renewal_required' && (
                <a class="button" href={BUY} target="_blank" rel="noopener noreferrer">
                  Renew access
                </a>
              )}
            </div>
            {state === 'unpublished' && (
              <p class="meta">You own this kit. No skills are published for this gateway yet.</p>
            )}
            {state === 'renewal_required' && <p class="meta">Renew this kit to access the available releases.</p>}
            {!!items.length && (
              <details open={filter.trim() ? true : undefined}>
                <summary>Choose skills ({visible.length})</summary>
                {visible.length ? (
                  <ul class="kit-skills-list">{visible.map((s) => row(kit, s))}</ul>
                ) : (
                  <p class="meta">No matching skills.</p>
                )}
              </details>
            )}
          </section>
        );
      })}
      <details class="kit-section">
        <summary>Built-in Skills · AgentKit Core ({core.length + remaining.length})</summary>
        <p class="meta">
          Core skills are shared across AgentKit kits.{' '}
          {data ? `${core.length} available through your kits.` : 'Check your purchases for access.'} Guide links open
          the public documentation.
        </p>
        <ul class="kit-skills-list">
          {core.map(({ kit, skill }) => row(kit, skill))}
          {remaining.map((name) => (
            <li key={name} class="kit-skill-row">
              <span>ak-{name}</span>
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
      </details>
    </section>
  );
}
