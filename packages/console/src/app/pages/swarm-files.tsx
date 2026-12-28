import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Failure } from '../api.js';
import { FailureNotice, KeyValues, Panel, Status } from '../components.js';
import { formatTime, relativeTime } from '../format.js';
import { saveFile } from '../save-file.js';
import { type ResourceState, useConsole } from '../state.js';
import {
  attachedFilesLeft,
  CANNOT_SHOW,
  contentStateOf,
  fileName,
  fileStatus,
  fileUntil,
  isContentGone,
  isPatch,
  outputLabel,
  runtimeCopies,
  type SwarmFile,
  sizeLabel,
  textOf,
  titleOf,
  whyDeleted,
  whyNotOpen,
} from '../swarm.js';
import { tasksOf } from '../swarm-tasks.js';
import { outputZip, readyOutputs } from '../swarm-zip.js';
import { ConfirmButton, DiffView, OutputView } from './swarm-parts.js';

/** The date first: how long files stay is what a person plans with. */
const Until = ({ value, now }: { value: number; now: number }) => (
  <time dateTime={new Date(value).toISOString()}>
    {formatTime(value)} ({relativeTime(value, now)})
  </time>
);

/** One file: open what is text in place, save any. What a file holds is only ever shown as text. */
function FileRow({
  runId,
  file,
  until,
  madeBy,
  now,
  onGone,
}: {
  runId: string;
  file: SwarmFile;
  /** Its own time, or null when the one the panel gives holds for it. */
  until: number | null;
  /** The task that handed it over or goes on with it, in a run with several. */
  madeBy: string | null;
  now: number;
  onGone: () => void;
}) {
  const { client, onSignedOut } = useConsole();
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'open' | 'download' | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const name = fileName(file);
  const { artifactId } = file;
  const status = fileStatus(file);
  const barred = whyNotOpen(file);

  const read = async (why: 'open' | 'download'): Promise<ArrayBuffer | null> => {
    if (artifactId === null || busy) return null;
    setBusy(why);
    setFailure(null);
    const answer = await client.file(runId, artifactId);
    setBusy(null);
    if (answer.ok) {
      if (why === 'open') setBytes(answer.data);
      return answer.data;
    }
    setFailure(answer);
    if (answer.kind === 'signed_out') onSignedOut();
    else if (answer.code === 'content_deleted' || answer.kind === 'missing') onGone();
    return null;
  };
  const download = async () => {
    const data = await read('download');
    // Never the type the file claims: the browser saves the bytes and has nothing to run or show.
    if (data) saveFile(data, 'application/octet-stream', name);
  };
  const toggle = async () => {
    if (open) {
      setOpen(false);
      setBytes(null);
    } else if (await read('open')) setOpen(true);
  };
  const text = open && bytes ? textOf(bytes) : null;

  return (
    <li class="swarm-card">
      <div class="swarm-card-head">
        <strong>{name}</strong>
        {file.state === 'ready' ? null : <Status tone={status.tone}>{status.label}</Status>}
      </div>
      {madeBy ? (
        <p class="meta">
          {file.direction === 'input' ? 'Saved work for' : 'From'}: {madeBy}
        </p>
      ) : null}
      <p class="meta">
        {outputLabel(file.kind)}, {sizeLabel(file.bytes)}
        {until === null ? null : (
          <>
            {' '}
            · available until <Until value={until} now={now} />
          </>
        )}
      </p>
      {status.why ? <p class="meta">{status.why}</p> : null}
      {artifactId === null ? null : (
        <>
          {barred ? <p class="meta">{barred}</p> : null}
          <div class="actions">
            {barred ? null : (
              <button
                type="button"
                aria-expanded={open}
                aria-label={`${open ? 'Close' : 'Open'} ${name}`}
                onClick={toggle}
              >
                {busy === 'open' ? 'Opening…' : open ? 'Close' : 'Open'}
              </button>
            )}
            <button type="button" aria-label={`Download ${name}`} onClick={download}>
              {busy === 'download' ? 'Downloading…' : 'Download'}
            </button>
          </div>
        </>
      )}
      {failure?.code === 'content_deleted' || failure?.kind === 'missing' ? (
        <p role="alert">This file is no longer available: its time was over or it was deleted.</p>
      ) : failure ? (
        <FailureNotice failure={failure} />
      ) : null}
      {!open || !bytes ? null : text === null ? (
        <p class="meta">{CANNOT_SHOW}</p>
      ) : text === '' ? (
        <p class="meta">This file is empty.</p>
      ) : isPatch(file) ? (
        <DiffView label={`Changes in ${name}`} diff={text} />
      ) : (
        <OutputView label={`Content of ${name}`} text={text} />
      )}
    </li>
  );
}

function DownloadOutputs({ files, run, onGone }: { files: SwarmFile[]; run: SwarmRunView; onGone: () => void }) {
  const { client, onSignedOut } = useConsole();
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState(false);
  const transfer = useRef<AbortController | null>(null);
  const outputs = readyOutputs(files);
  const until = run.content.availableUntil;
  const selection = JSON.stringify(outputs);
  useEffect(
    () => () => {
      transfer.current?.abort();
      transfer.current = null;
    },
    [run.runId, selection, until],
  );
  if (outputs.length === 0) return null;
  const download = async () => {
    if (transfer.current) return;
    const controller = new AbortController();
    transfer.current = controller;
    setWorking(true);
    setFailed(false);
    const read = async (id: string) => {
      const answer = await client.file(run.runId, id);
      if (!answer.ok) {
        if (answer.kind === 'signed_out') onSignedOut();
        else if (answer.kind === 'missing' || answer.code === 'content_deleted') onGone();
        throw new Error('File unavailable');
      }
      return answer.data;
    };
    try {
      const zip = await outputZip(outputs, read, controller.signal);
      if (until !== null && Date.now() >= until) throw new Error('Content expired');
      controller.signal.throwIfAborted();
      saveFile(zip, 'application/zip', 'swarm-outputs.zip');
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (transfer.current === controller) transfer.current = null;
      setWorking(false);
    }
  };
  return (
    <div class="actions">
      <button type="button" onClick={download} disabled={working}>
        {working ? 'Preparing ZIP…' : `Download outputs as ZIP (${outputs.length})`}
      </button>
      {failed ? <p role="alert">No ZIP was saved. Check that the files are still available and try again.</p> : null}
    </div>
  );
}

function FileGroup({
  title,
  files,
  untilOf,
  makerOf,
  ...row
}: {
  title: string;
  files: SwarmFile[];
  untilOf: (file: SwarmFile) => number | null;
  makerOf: (file: SwarmFile) => string | null;
} & Omit<Parameters<typeof FileRow>[0], 'file' | 'until' | 'madeBy'>) {
  if (files.length === 0) return null;
  return (
    <>
      <h3>{title}</h3>
      <ul class="swarm-list">
        {files.map((file, index) => (
          <FileRow key={file.artifactId ?? index} file={file} until={untilOf(file)} madeBy={makerOf(file)} {...row} />
        ))}
      </ul>
    </>
  );
}

/** How far the deletion is, place by place. Nothing is called deleted before it is reported gone. */
function Deletion({ run, attached, now }: { run: SwarmRunView; attached: boolean | null; now: number }) {
  const deleted = contentStateOf(run, now) === 'deleted';
  const copies = runtimeCopies(run, now);
  const gone = run.content.runtimeDeletion?.confirmed === true;
  const left = attachedFilesLeft(run, attached);
  return (
    <>
      <p>
        <strong>
          {!deleted
            ? 'Deleting the saved content…'
            : gone
              ? 'The saved content of this run was deleted.'
              : 'The saved content was deleted here, but not everywhere yet.'}
        </strong>{' '}
        {deleted ? null : 'It can no longer be opened. This page says when it is gone.'}
      </p>
      <KeyValues
        items={[
          [
            run.privacy === 'private' ? 'Goal, results and all files' : 'Goal, results and files the agents made',
            <Status key="here" tone={deleted ? 'ok' : 'warn'}>
              {deleted ? 'Deleted' : 'Being deleted'}
            </Status>,
          ],
          [
            'Copies where the agents ran',
            <>
              <Status tone={copies.tone}>{copies.label}</Status> <span class="meta">{copies.detail}</span>
            </>,
          ],
          ...(left ? [left] : []),
          ['What it cost', 'Kept'],
        ]}
      />
      <p class="meta">
        {whyDeleted(run)} It cannot be restored. If you need it again, ask your agent to start a new run.
      </p>
    </>
  );
}

function Consequences({ run, files, now }: { run: SwarmRunView; files: readonly SwarmFile[]; now: number }) {
  const isPrivate = run.privacy === 'private';
  const attached = files.filter(({ direction, state }) => direction === 'input' && state === 'ready');
  return (
    <ul>
      <li>
        Deleted now, for good: the goal, the results, the activity log and{' '}
        {isPrivate ? 'all files, any attached ones included' : 'the files the agents made'}.
      </li>
      <li>Kept: what the run cost and that you approved it.</li>
      {isPrivate
        ? null
        : attached.map((file) =>
            file.expiresAt === null ? null : (
              <li key={file.artifactId}>
                Kept: {fileName(file)}, which was attached, until <Until value={file.expiresAt} now={now} />.
              </li>
            ),
          )}
      {run.repository ? <li>What it already published on GitHub stays there.</li> : null}
      <li>Download what you still need first.</li>
    </ul>
  );
}

/** What a finished run left: its files, until when they stay, and deleting them earlier. */
export function FilesPanel({
  run,
  result,
  now,
  busy,
  locked,
  onGone,
  onDelete,
}: {
  run: SwarmRunView;
  result: ResourceState<SwarmResultView>;
  now: number;
  busy: boolean;
  locked: boolean;
  /** A file turned out to be deleted: read the run again. */
  onGone: () => void;
  onDelete: () => void;
}) {
  const gone = isContentGone(run, now);
  const progress = useRef<HTMLDivElement>(null);
  const asked = useRef(false);
  // The list of files goes away with the content, so what it said about attached files is kept here.
  const attached = useRef<boolean | null>(null);
  if (result.last) {
    attached.current = result.last.data.files.some(
      ({ direction, state }) => direction === 'input' && state === 'ready',
    );
  }
  // The button that had the focus is gone with the files, so the focus goes to what replaced it.
  useEffect(() => {
    if (gone && asked.current) progress.current?.focus();
    asked.current = false;
  }, [gone]);
  if (gone) {
    return (
      <Panel title="Files" id="swarm-files">
        <div class="swarm-files" role="status" tabIndex={-1} ref={progress}>
          <Deletion run={run} attached={attached.current} now={now} />
        </div>
      </Panel>
    );
  }
  const { availableUntil, state } = run.content;
  const files = result.last?.data.files ?? [];
  const untilOf = (file: SwarmFile) => fileUntil(file, { privacy: run.privacy, availableUntil });
  const makerOf = ({ assignmentId }: SwarmFile) => {
    const maker = run.assignments.length > 1 ? tasksOf(run).find(({ id }) => id === assignmentId) : undefined;
    return maker ? titleOf(maker.title) : null;
  };
  const row = {
    runId: run.runId,
    untilOf,
    makerOf,
    now,
    onGone: () => {
      result.reload();
      onGone();
    },
  };
  return (
    <Panel title="Files" id="swarm-files">
      {state === 'collecting' ? (
        <p role="status">The files are still being saved. This page updates by itself.</p>
      ) : null}
      {availableUntil === null ? null : (
        <p>
          {run.privacy === 'private'
            ? 'This run is private. Its goal, results and files, attached ones included,'
            : 'The goal, results and files the agents made'}{' '}
          can be opened until <Until value={availableUntil} now={now} />, then they are deleted.{' '}
          {files.some((file) => untilOf(file) !== null) ? 'If a file shows its own time, that time counts. ' : ''}
          Download what you want to keep.
        </p>
      )}
      {result.last ? (
        files.length === 0 && state !== 'collecting' ? (
          <p class="empty-state">This run left no files.</p>
        ) : (
          <>
            {state === 'available' && !locked && !busy ? (
              <DownloadOutputs files={files} run={run} onGone={row.onGone} />
            ) : null}
            <FileGroup
              title="Made by the agents"
              files={files.filter((file) => file.direction === 'output')}
              {...row}
            />
            <FileGroup
              title="Attached to the run"
              files={files.filter((file) => file.direction === 'input')}
              {...row}
            />
          </>
        )
      ) : result.loading ? (
        <p class="meta">Loading files…</p>
      ) : (
        <p>
          The files could not be listed.{' '}
          <button type="button" onClick={result.reload}>
            Try again
          </button>
        </p>
      )}
      {run.content.runtimeDeletion?.confirmed === false ? (
        <div class="swarm-files">
          <KeyValues
            items={[
              [
                'Copies where the agents ran',
                <>
                  <Status tone={runtimeCopies(run, now).tone}>{runtimeCopies(run, now).label}</Status>{' '}
                  <span class="meta">{runtimeCopies(run, now).detail}</span>
                </>,
              ],
            ]}
          />
        </div>
      ) : null}
      {locked ? null : (
        <div class="swarm-controls">
          <ConfirmButton
            label="Delete saved content"
            keepLabel="Keep it"
            busy={busy}
            consequences={<Consequences run={run} files={files} now={now} />}
            onConfirm={() => {
              asked.current = true;
              onDelete();
            }}
          />
        </div>
      )}
    </Panel>
  );
}
