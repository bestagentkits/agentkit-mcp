import type { SkillCatalog, SkillInstallationView } from '@agentkit-mcp/core/console-api';
import { ChangeOutcome, KeyValues, Panel, Status, Time, useNow } from '../components.js';
import { href, navigate } from '../router.js';
import { useChange, useConsole } from '../state.js';
import { LIBRARY, STORE, skillPath } from './skill-library.js';

export function SkillRelease({
  release,
  installed,
  locked,
  reload,
  query,
}: {
  release: NonNullable<SkillCatalog['release']>;
  installed: SkillInstallationView | undefined;
  locked: boolean;
  reload: () => void;
  query: URLSearchParams;
}) {
  const { client } = useConsole();
  const change = useChange();
  const now = useNow();
  const { identity, version, releaseDigest, sourceProvenance: source } = release;
  const current = installed?.version === version && installed.releaseDigest === releaseDigest;
  const action = installed ? 'Update' : 'Install';
  const back = {
    category: query.get('category') ?? '',
    sort: query.get('sort') ?? '',
    q: query.get('q') ?? '',
    cursor: query.get('cursor') ?? '',
    filter: query.get('filter') ?? '',
  };
  async function apply() {
    const result = await change.run(`${action} ${identity}`, () =>
      installed
        ? client.post('POST /skills/library/{publisher}/{slug}/update', skillPath(identity), {
            version,
            revision: installed.revision,
            expectedDigest: releaseDigest,
          })
        : client.post(
            'POST /skills/library',
            {},
            { identity, version, createOnly: true, expectedDigest: releaseDigest },
          ),
    );
    if (result) reload();
  }
  return (
    <Panel title={identity} actions={<a href={href(STORE, back)}>Back to store</a>}>
      <div class="filters">
        <Status tone="ok">Verified manifest</Status>
        <label>
          Version
          <select
            value={version}
            onChange={(e) => navigate(href(STORE, { ...back, identity, version: e.currentTarget.value }))}
          >
            {[...new Set([version, ...release.versions])].map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {installed && (
          <span>
            Installed v{installed.version} · Revision {installed.revision}
          </span>
        )}
      </div>
      {release.adaptedName && (
        <p class="notice">
          The gateway verifies the signed original, then removes the legacy <code>ak:</code> prefix from the skill name
          for MCP. The preview shows what your client receives.
        </p>
      )}
      {release.keysUnavailable && (
        <p class="notice notice-warn">
          Signature verified with the trusted key. The registry’s latest revocation list was unavailable.
        </p>
      )}
      <KeyValues
        items={[
          ['Publisher', `${release.publisher.handle} · ${release.publisher.verifiedBy}`],
          ['Channel', release.channel],
          ['Published', <Time value={release.createdAt} now={now} />],
          [
            'Contents',
            `${release.fileCount} files · ${release.treeSize.toLocaleString()} bytes · ${release.scriptCount} declared scripts`,
          ],
          [
            'Source',
            source ? (
              <code>
                {source.repo} · {source.path} · {source.commit}
              </code>
            ) : (
              'No provenance declared'
            ),
          ],
          ['Signing key', <code>{release.keyId}</code>],
          ['Release digest', <code>{releaseDigest}</code>],
        ]}
      />
      <p class="meta">
        The signature confirms the release contents. Review the publisher before exposing instructions to your agents.
        The gateway does not run scripts.
      </p>
      <div class="filters">
        {current ? (
          <Status tone="ok">Installed</Status>
        ) : (
          <button type="button" disabled={locked || !!change.busy} onClick={apply}>
            {change.busy ? 'Verifying…' : `${action} v${version}`}
          </button>
        )}
        <a href={href(LIBRARY)}>My Skills</a>
      </div>
      <details>
        <summary>Preview SKILL.md · first 32 KiB</summary>
        <p class="meta">Untrusted publisher text. Any external commands or dependencies require a separate runtime.</p>
        <pre>{release.preview}</pre>
      </details>
      {change.last && (
        <ChangeOutcome
          {...change.last}
          success={() => (
            <>
              {identity} v{version} is in your library. Refresh your client’s skills or reconnect.
            </>
          )}
        />
      )}
    </Panel>
  );
}
