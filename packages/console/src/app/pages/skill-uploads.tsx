import type { SkillUploadResults, UploadedSkillView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient } from '../api.js';
import { ChangeOutcome, Resource, Time, useNow } from '../components.js';
import { Dismissable } from '../dismiss.js';
import { href, navigate } from '../router.js';
import {
  archiveOf,
  droppedFiles,
  fileCount,
  fileSize,
  MAX_UPLOAD_BYTES,
  type PickedFile,
  toItems,
} from '../skill-files.js';
import { useChange, useConsole, useResource } from '../state.js';
import { DownloadButtons, SkillDetail } from './skill-detail.js';
import { LIBRARY } from './skill-library.js';

export async function readUploads(client: ConsoleClient): Promise<ApiResult<UploadedSkillView[]>> {
  const items: UploadedSkillView[] = [];
  let offset = 0;
  for (;;) {
    const page = await client.get('GET /skills/uploads', {}, { limit: 100, offset });
    if (!page.ok) return page;
    items.push(...page.data.items);
    if (page.data.nextOffset === null) return { ...page, data: items };
    offset = page.data.nextOffset;
  }
}

type Row = SkillUploadResults['results'][number] & { key: string; zip?: Blob; file?: string };

const OUTCOME: Record<Row['status'], string> = {
  added: 'Added',
  replaced: 'Replaced',
  unchanged: 'Already up to date',
  exists: 'Not changed',
  refused: 'Not added',
};

function Dropzone({ locked, reload }: { locked: boolean; reload: () => void }) {
  const { client, onSignedOut } = useConsole();
  const [rows, setRows] = useState<Row[]>([]);
  const [progress, setProgress] = useState('');
  const [over, setOver] = useState(false);
  const busy = !!progress;

  async function send(label: string, zip: Blob, replace: string[]): Promise<Row[]> {
    const result = await client.uploadSkills(zip, label, replace);
    if (!result.ok) {
      if (result.kind === 'signed_out') onSignedOut();
      return [{ key: label, name: label, status: 'refused', message: result.message }];
    }
    return result.data.results.map((r, i) => ({ ...r, key: `${label}/${i}`, zip, file: label }));
  }

  async function upload(files: PickedFile[]) {
    const { items, ignored } = toItems(files);
    const done: Row[] = ignored.map((name) => ({
      key: name,
      name,
      status: 'refused',
      message: 'Choose a folder, a .zip or a .skill file',
    }));
    setRows([...done]);
    for (const [index, item] of items.entries()) {
      setProgress(`Uploading ${index + 1} of ${items.length}: ${item.label}`);
      let zip: Blob;
      try {
        zip = await archiveOf(item);
      } catch {
        done.push({
          key: `${index}/read`,
          name: item.label,
          status: 'refused',
          message: 'This browser cannot read it',
        });
        continue;
      }
      if (zip.size > MAX_UPLOAD_BYTES) {
        const message = `Larger than ${fileSize(MAX_UPLOAD_BYTES)}; upload fewer skills at a time`;
        done.push({ key: `${index}/size`, name: item.label, status: 'refused', message });
      } else done.push(...(await send(item.label, zip, [])).map((r) => ({ ...r, key: `${index}/${r.key}` })));
      setRows([...done]);
    }
    setRows([...done]);
    setProgress('');
    reload();
  }

  async function replace(row: Row) {
    if (!row.zip || !row.file) return;
    setProgress(`Replacing ${row.name}`);
    const answer = await send(row.file, row.zip, [row.name]);
    const next = answer.find((r) => r.name === row.name) ?? answer[0];
    if (next) setRows((current) => current.map((r) => (r.key === row.key ? { ...next, key: row.key } : r)));
    setProgress('');
    reload();
  }

  const picked = (input: HTMLInputElement) => {
    const files = [...(input.files ?? [])].map((file) => ({ path: file.webkitRelativePath || file.name, file }));
    input.value = '';
    if (files.length) upload(files);
  };

  return (
    <>
      <section
        aria-label="Upload skills"
        class={over ? 'skill-drop over' : 'skill-drop'}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          if (locked || busy || !e.dataTransfer) return;
          droppedFiles(e.dataTransfer).then(upload, () =>
            setRows([{ key: 'drop', name: 'Drop', status: 'refused', message: 'Those files could not be read' }]),
          );
        }}
      >
        <p>
          <strong>Drop skill folders, .zip or .skill files here</strong>
        </p>
        <p class="meta">
          Each skill is a folder with a SKILL.md file. Up to {fileSize(MAX_UPLOAD_BYTES)} at a time. Only your agents
          can see them.
        </p>
        <div class="skill-actions">
          <label class="button">
            Choose .zip or .skill
            <input
              type="file"
              class="visually-hidden"
              multiple
              accept=".zip,.skill"
              disabled={locked || busy}
              onChange={(e) => picked(e.currentTarget)}
            />
          </label>
          <label class="button">
            Choose a folder
            <input
              type="file"
              class="visually-hidden"
              // The one attribute that lets a browser pick a folder.
              {...{ webkitdirectory: true }}
              disabled={locked || busy}
              onChange={(e) => picked(e.currentTarget)}
            />
          </label>
        </div>
      </section>
      <p class="meta" role="status">
        {progress}
      </p>
      {rows.length > 0 && (
        <ul class="rows" aria-label="Upload results">
          {rows.map((row) => (
            <li key={row.key}>
              <div class="row-main">
                <p class="row-title">{row.name}</p>
                <p class="row-sub">
                  {OUTCOME[row.status]}
                  {row.message ? `. ${row.message}` : ''}
                </p>
              </div>
              {row.status === 'exists' && (
                <button type="button" disabled={locked || busy} onClick={() => replace(row)}>
                  Replace with this one
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const statusOf = (skill: UploadedSkillView) =>
  skill.waiting ? 'Waiting for you to turn it on' : skill.enabled ? 'Enabled' : 'Disabled';

function Detail({
  name,
  query,
  locked,
  reload,
}: {
  name: string;
  query: URLSearchParams;
  locked: boolean;
  reload: () => void;
}) {
  const { client } = useConsole();
  const now = useNow();
  const change = useChange();
  const detail = useResource(() => client.get('GET /skills/uploads/{name}', { name }), [name]);
  return (
    <Resource state={detail} now={now} label={name}>
      {({ skill, files }) => (
        <>
          {change.last && <ChangeOutcome {...change.last} success={() => <>{change.last?.label} completed.</>} />}
          <SkillDetail
            // A new revision reads its files again, so what is on screen is what gets turned on.
            key={skill.revision}
            view="uploaded"
            skill={skill.name}
            title={skill.name}
            description={skill.description}
            facts={[
              ['Version', skill.version ?? 'Not stated'],
              ['Size', `${fileSize(skill.size)} in ${fileCount(skill.fileCount)}`],
              ['Status', statusOf(skill)],
              ...(skill.author === null ? [] : [['Written by', `${skill.author}, from chat`] as [string, string]]),
              ['Added', <Time value={skill.uploadedAt} now={now} />],
              ['Updated', <Time value={skill.updatedAt} now={now} />],
              ['Address', <code>{skill.uri}</code>],
            ]}
            metadata={skill.metadata}
            files={files}
            file={query.get('file')}
            read={(path) => client.get('GET /skills/uploads/{name}/file', { name }, { path })}
            actions={
              <>
                {/* The revision on screen is the one approved: a change made meanwhile is refused. */}
                <button
                  type="button"
                  disabled={locked || !!change.busy}
                  onClick={async () => {
                    const label = `${skill.enabled ? 'Turn off' : 'Turn on'} ${name}`;
                    const body = { enabled: !skill.enabled, revision: skill.revision };
                    await change.run(label, () => client.patch('PATCH /skills/uploads/{name}', { name }, body));
                    detail.reload();
                    reload();
                  }}
                >
                  {skill.enabled ? 'Turn off' : 'Turn on'}
                </button>
                <DownloadButtons name={skill.name} read={() => client.skillArchive({ name })} />
              </>
            }
          />
        </>
      )}
    </Resource>
  );
}

export function UploadedSkills({
  query,
  skills,
  locked,
  reload,
}: {
  query: URLSearchParams;
  skills: UploadedSkillView[];
  locked: boolean;
  reload: () => void;
}) {
  const { client } = useConsole();
  const now = useNow();
  const change = useChange();
  const [remove, setRemove] = useState<string | null>(null);
  const chosen = query.get('skill');
  const q = (query.get('q') ?? '').toLowerCase();
  const visible = skills.filter((s) => s.name.includes(q) || s.description.toLowerCase().includes(q));
  const disabled = locked || !!change.busy;
  async function apply(label: string, action: () => Promise<ApiResult<unknown>>) {
    setRemove(null);
    if (await change.run(label, action)) reload();
  }
  if (chosen) return <Detail name={chosen} query={query} locked={locked} reload={reload} />;
  return (
    <section aria-label="Your uploads">
      <Dropzone locked={locked} reload={reload} />
      {skills.length > 5 && (
        <form
          class="filters"
          onSubmit={(e) => {
            e.preventDefault();
            const value = String(new FormData(e.currentTarget).get('q')).trim();
            navigate(href(LIBRARY, { view: 'uploaded', q: value }));
          }}
        >
          <label class="field">
            Find uploaded skills
            <input name="q" type="search" value={query.get('q') ?? ''} placeholder="Name or description" />
          </label>
          <button type="submit">Filter</button>
        </form>
      )}
      {change.last && <ChangeOutcome {...change.last} success={() => <>{change.last?.label} completed.</>} />}
      {!visible.length && skills.length > 0 && <p class="notice">No skills match.</p>}
      <ul class="rows library-rows">
        {visible.map((skill) => {
          const { name, enabled } = skill;
          return (
            <li key={name}>
              <div class="row-main">
                <h3 class="row-title">
                  <a href={href(LIBRARY, { view: 'uploaded', skill: name })}>{name}</a>
                </h3>
                <p class="row-sub">{skill.description}</p>
                <p class="row-sub">
                  {statusOf(skill)}
                  {skill.author === null ? '' : ` · Written by ${skill.author}`}
                  {skill.version ? ` · v${skill.version}` : ''} · {fileCount(skill.fileCount)} · {fileSize(skill.size)}{' '}
                  · Updated <Time value={skill.updatedAt} now={now} />
                </p>
              </div>
              {/* A skill an agent wrote is turned on from its own page, after reading it. */}
              {skill.author !== null && !enabled ? (
                <a class="button" href={href(LIBRARY, { view: 'uploaded', skill: name })}>
                  Review
                </a>
              ) : (
                <input
                  type="checkbox"
                  role="switch"
                  class="switch"
                  checked={enabled}
                  aria-checked={enabled}
                  disabled={disabled}
                  aria-label={`${name} enabled`}
                  onChange={() =>
                    apply(`${enabled ? 'Disable' : 'Enable'} ${name}`, () =>
                      client.patch(
                        'PATCH /skills/uploads/{name}',
                        { name },
                        { enabled: !enabled, revision: skill.revision },
                      ),
                    )
                  }
                />
              )}
              <div class="filters">
                <a class="button" href={href(LIBRARY, { view: 'uploaded', skill: name })}>
                  View files
                </a>
                <DownloadButtons name={name} read={() => client.skillArchive({ name })} />
                <button type="button" disabled={disabled} onClick={() => setRemove(name)}>
                  Remove
                </button>
              </div>
              {remove === name && (
                <Dismissable tag="div" class="notice notice-warn" onDismiss={() => setRemove(null)}>
                  Remove {name}? This deletes its files. Download it first to keep a copy.
                  <div class="filters">
                    <button type="button" onClick={() => setRemove(null)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        apply(`Remove ${name}`, () => client.del('DELETE /skills/uploads/{name}', { name }))
                      }
                    >
                      Confirm removal
                    </button>
                  </div>
                </Dismissable>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
