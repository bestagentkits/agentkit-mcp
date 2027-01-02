import type { SkillFileContent } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import { KeyValues, Resource, useNow } from '../components.js';
import { href } from '../router.js';
import { saveFile } from '../save-file.js';
import { fileSize } from '../skill-files.js';
import { useResource } from '../state.js';
import { LIBRARY } from './skill-library.js';

export interface DetailFile {
  path: string;
  size: number;
  mimeType: string;
  readable?: boolean;
}

/** Images shown as pictures; everything else is shown as text or not at all, never as markup. */
const PICTURES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const pictureType = (path: string) => {
  const ext = path.split('.').pop()?.toLowerCase();
  const type = `image/${ext === 'jpg' ? 'jpeg' : ext}`;
  return PICTURES.has(type) ? type : undefined;
};

const shown = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));

/** Download one skill as `<name>.zip` or `<name>.skill`: the same archive under either name. */
export function DownloadButtons({ name, read }: { name: string; read: () => Promise<ApiResult<ArrayBuffer>> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function download(extension: 'zip' | 'skill') {
    setBusy(true);
    setError('');
    const result = await read();
    setBusy(false);
    if (result.ok) saveFile(result.data, 'application/zip', `${name}.${extension}`);
    else setError(result.message);
  }
  return (
    <>
      <button type="button" disabled={busy} onClick={() => download('zip')} aria-label={`Download ${name} as zip`}>
        Download .zip
      </button>
      <button type="button" disabled={busy} onClick={() => download('skill')} aria-label={`Download ${name} as .skill`}>
        .skill
      </button>
      {error && (
        <p class="notice notice-warn" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function Viewer({ path, read }: { path: string; read: (path: string) => Promise<ApiResult<SkillFileContent>> }) {
  const content = useResource(() => read(path), [path]);
  const now = useNow();
  return (
    <Resource state={content} now={now} label={path}>
      {(file) => {
        const picture = pictureType(file.path);
        if (file.encoding === 'base64' && picture) {
          return <img class="skill-picture" src={`data:${picture};base64,${file.content}`} alt={file.path} />;
        }
        if (file.encoding !== 'utf-8') {
          return <p class="notice">No preview for this file. Download the skill to open it.</p>;
        }
        return (
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard must be able to scroll a long file.
          <pre class="skill-source" tabIndex={0}>
            {file.content || '(empty file)'}
          </pre>
        );
      }}
    </Resource>
  );
}

/** One skill: what it says about itself, its files, and the chosen file's content. */
export function SkillDetail({
  view,
  skill,
  title,
  description,
  facts,
  metadata,
  files,
  file,
  read,
  actions,
}: {
  view: string;
  skill: string;
  title: string;
  description: string;
  facts: readonly [string, ComponentChildren][];
  metadata: Record<string, unknown>;
  files: readonly DetailFile[];
  file: string | null;
  read: (path: string) => Promise<ApiResult<SkillFileContent>>;
  actions: ComponentChildren;
}) {
  const open = files.find((f) => f.path === file) ?? files.find((f) => f.path === 'SKILL.md');
  // Name, description and version are shown above; `metadata` is listed entry by entry.
  const extra = Object.entries(metadata).flatMap(([key, value]): [string, unknown][] => {
    if (key === 'name' || key === 'description' || key === 'version') return [];
    if (key === 'metadata' && value && typeof value === 'object' && !Array.isArray(value)) return Object.entries(value);
    return [[key, value]];
  });
  return (
    <section aria-label={title}>
      <p class="crumbs">
        <a href={href(LIBRARY, { view })}>Back to the list</a>
      </p>
      <h2 class="row-title">{title}</h2>
      <p>{description}</p>
      <div class="skill-actions">{actions}</div>
      <KeyValues items={[...facts, ...extra.map(([key, value]): [string, ComponentChildren] => [key, shown(value)])]} />
      <div class="skill-files">
        <nav aria-label="Files">
          <h3>Files ({files.length})</h3>
          <ul>
            {files.map((f) => (
              <li key={f.path}>
                {f.readable === false ? (
                  <span class="meta">{f.path} (script, not shown)</span>
                ) : (
                  <a
                    href={href(LIBRARY, { view, skill, file: f.path })}
                    aria-current={f.path === open?.path ? 'true' : undefined}
                  >
                    {f.path}
                  </a>
                )}{' '}
                <span class="skill-note">{fileSize(f.size)}</span>
              </li>
            ))}
          </ul>
        </nav>
        <div>{open && open.readable !== false ? <Viewer key={open.path} path={open.path} read={read} /> : null}</div>
      </div>
    </section>
  );
}
