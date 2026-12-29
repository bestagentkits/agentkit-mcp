import { href } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { ruleStatus } from '../swarm-triggers.js';

/** The rules that are on or paused, at a glance; making and changing them is on their own page. */
export function GitHubRules({ now }: { now: number }) {
  const { client } = useConsole();
  const rules = useResource(() => client.get('GET /swarm/triggers', {}, { limit: 50 }), []);
  const live = rules.result?.ok ? rules.result.data.triggers.filter((rule) => rule.state !== 'revoked') : [];
  return (
    <section class="swarm-block">
      <h2>Rules for GitHub issues</h2>
      <p>Let a label or a comment on an issue start work, within limits you set.</p>
      {live.length > 0 ? (
        <ul class="swarm-rule-list">
          {live.map((rule) => (
            <li key={rule.id}>
              <span>{rule.repository}</span>
              <span class="meta">{ruleStatus(rule, now).label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <a class="button" href={href('/swarm/triggers')}>
        Manage rules for GitHub issues
      </a>
    </section>
  );
}
