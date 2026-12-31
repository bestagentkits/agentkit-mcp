export interface SshTarget {
  targetId: string;
  alias: string;
  environment: string;
  os: string;
  hostKey: string;
  taskDigests?: Record<string, string>;
  roots: { rootId: string; read: boolean; write: boolean; export: boolean; backend?: 'managed'; replace?: boolean }[];
  actions: { actionId: string; services?: string[] }[];
}

/** A task or restart the owner may let run without asking, at the version shown. */
export interface SshPreapproval {
  actionId: string;
  serviceId?: string;
  version?: string;
  definition: string;
  approved: boolean;
}
export interface SshRights {
  actions: string[];
  services?: string[];
  read: string[];
  write: string[];
  replace?: string[];
  export: string[];
}
export interface SshView {
  runners: {
    runnerId: string;
    key: string;
    status: 'pending' | 'active' | 'suspended' | 'revoked';
    targets: SshTarget[];
    lastSeen?: number;
  }[];
  grants: (SshRights & {
    grantId: string;
    targetId: string;
    clientId: string;
    expiresAt: number;
    preapprovals: SshPreapproval[];
  })[];
  jobs: {
    jobId: string;
    tool: string;
    actionId?: string;
    preApprovalId?: string;
    deadline: number;
    targetId: string;
    clientId: string;
    status: string;
    createdAt: number;
    traceId: string;
    plan?: { args?: { rootId?: string; path?: string; mode?: string; params?: { serviceId?: string } } };
    receipt?: object;
    verification?: { verified: boolean; before?: string; after?: string; source: 'runner' };
    code?: string;
  }[];
}

/** A single service allowlist applies to every service action in the grant. */
export function serviceOptions(target: SshTarget, data: FormData): string[] | undefined {
  const actions = target.actions.filter(
    (a) => a.actionId.startsWith('service.') && data.getAll('actions').includes(a.actionId),
  );
  if (!actions.length) return undefined;
  return (actions[0]?.services ?? []).filter((id) => actions.every((a) => a.services?.includes(id)));
}

/** Only issue rights the person selected and the runner advertises for this specific server. */
export function selectedRights(target: SshTarget, data: FormData): SshRights {
  const roots = (mode: 'read' | 'write' | 'export') =>
    target.roots
      .filter((r) => r[mode] && (mode !== 'export' || r.read) && data.getAll(mode).includes(r.rootId))
      .map((r) => r.rootId);
  const exportRoots = roots('export');
  const replace = target.roots
    .filter(
      (r) => r.backend === 'managed' && r.read && r.write && r.replace && data.getAll('replace').includes(r.rootId),
    )
    .map((r) => r.rootId);
  const services = serviceOptions(target, data)?.filter((id) => data.getAll('services').includes(id));
  return {
    ...(services ? { services } : {}),
    actions: target.actions.filter((a) => data.getAll('actions').includes(a.actionId)).map((a) => a.actionId),
    read: [...new Set([...roots('read'), ...exportRoots, ...replace])],
    write: [...new Set([...roots('write'), ...replace])],
    ...(replace.length ? { replace } : {}),
    export: exportRoots,
  };
}

/**
 * Services start ticked, so ticking "Restart services · nginx" is enough on its own; a grant that
 * already names services starts with its own, so changing it never adds one unasked.
 */
export const serviceStartsTicked = (existing: SshRights | undefined, serviceId: string): boolean =>
  !existing?.services?.length || existing.services.includes(serviceId);

/** The choice that keeps the end time an app's access already has. */
export const KEEP_END = 'keep';

/** When saved access ends: a number of hours from `now`, or as it ends today. */
export const grantEnd = (choice: unknown, current: number | undefined, now: number): number =>
  choice === KEEP_END && current ? current : now + Number(choice) * 3600000;

/** Whether two sets of rights allow exactly the same. */
export function sameRights(a: SshRights, b: SshRights): boolean {
  const all = (rights: SshRights) =>
    JSON.stringify(
      [rights.actions, rights.services, rights.read, rights.write, rights.replace, rights.export].map((list) =>
        [...(list ?? [])].sort(),
      ),
    );
  return all(a) === all(b);
}

/** What an action does, for a person. */
export function actionLabel(actionId: string, serviceId?: string): string {
  if (actionId === 'system.summary') return 'See system facts';
  if (actionId === 'disk.usage') return 'See disk space';
  if (actionId === 'service.status') return serviceId ? `Check ${serviceId}` : 'Check services';
  if (actionId === 'service.restart') return serviceId ? `Restart ${serviceId}` : 'Restart services';
  return actionId.startsWith('task.') ? `Run ${actionId}` : actionId;
}

/** Where a request that no longer waits for the owner stands: a short state, and what it means. */
const JOB_STATES: Readonly<Record<string, readonly [string, string]>> = {
  queued: ['approved, not run yet', 'It was approved and waits for the runner to pick it up.'],
  dispatched: ['running', 'It was approved and the runner is working on it.'],
  cancel_requested: ['stopping', 'It was cancelled, but the runner may already have acted.'],
  succeeded: ['done', 'It ran successfully.'],
  failed: ['failed', 'It did not succeed.'],
  denied: ['denied', 'It was denied, so nothing ran.'],
  expired: ['expired', 'Nobody answered in time, so nothing ran.'],
  cancelled: ['cancelled', 'It was cancelled before it ran.'],
  outcome_unknown: ['result unknown', 'It may have run; check the server.'],
};
const jobState = (status: string): readonly [string, string] =>
  (Object.hasOwn(JOB_STATES, status) && JOB_STATES[status]) || [status.replaceAll('_', ' '), 'See its receipt below.'];
export const jobStatus = (status: string): string => jobState(status)[0];
export const jobOutcome = (status: string): string => jobState(status)[1];

/** What a request asks for, in one line. */
export function jobLabel({ tool, actionId, plan }: SshView['jobs'][number]): string {
  const { rootId, path, mode, params } = plan?.args ?? {};
  const file = rootId ? `${rootId}/${path === '.' ? '' : (path ?? '')}` : 'a file';
  // The list carries parameters only while a request waits; afterwards the service is not repeated here.
  if (actionId === 'service.restart' && !params?.serviceId) return 'Restart a service';
  if (actionId === 'service.status' && !params?.serviceId) return 'Check a service';
  if (actionId) return actionLabel(actionId, params?.serviceId);
  if (tool === 'ssh_upload_file') return `${mode === 'replace' ? 'Replace' : 'Create'} ${file}`;
  if (tool === 'ssh_download_file') return `Download ${file}`;
  return tool === 'ssh_list_files' ? `List ${file}` : `Read ${file}`;
}

/** The request an approval link names, from `/console/ssh/requests/{jobId}`. */
export const requestedJob = (pathname: string) => /^\/console\/ssh\/requests\/([\w-]{1,64})\/?$/.exec(pathname)?.[1];

const LINKED_NAME = 'akmcp-console-ssh-name';
const KEEP_NAME_MS = 15 * 60_000;
const plainName = (name: string) =>
  name
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .slice(0, 64);

/**
 * A link from chat, `/console/ssh?name=web`, fills in the server name and nothing else. The gateway
 * brings the query back after sign-in; this tab also keeps the name for a few minutes, for a sign-in
 * that ends somewhere else first.
 */
export function keepLinkedName(pathname: string, search: string, now = Date.now()): void {
  const name = plainName(new URLSearchParams(search).get('name') ?? '');
  if (pathname !== '/console/ssh' || !name) return;
  try {
    sessionStorage.setItem(LINKED_NAME, JSON.stringify({ name, at: now }));
  } catch {
    // Storage may be unavailable; the person types the name instead.
  }
}

/** The name to start the setup with, read once: the address's own, else the one kept through sign-in. */
export function takeLinkedName(search: string, now = Date.now()): string {
  let kept: { name: string; at: number } | undefined;
  try {
    const stored = sessionStorage.getItem(LINKED_NAME);
    sessionStorage.removeItem(LINKED_NAME);
    kept = stored ? JSON.parse(stored) : undefined;
  } catch {
    // Nothing usable was kept.
  }
  const own = new URLSearchParams(search).get('name');
  if (own !== null) return plainName(own);
  return kept && now - kept.at < KEEP_NAME_MS ? plainName(String(kept.name)) : '';
}
// This runs when the console loads, before any sign-in screen leaves the page.
if (typeof location !== 'undefined') keepLinkedName(location.pathname, location.search);

/** The preset: everything the server offers that only looks. No change, export or task. */
export function readOnlyRights(target: SshTarget): SshRights {
  const looks = ['system.summary', 'disk.usage', 'service.status'];
  const actions = target.actions.filter((a) => looks.includes(a.actionId));
  const services = actions.find((a) => a.actionId === 'service.status')?.services;
  return {
    ...(services?.length ? { services: [...services] } : {}),
    actions: actions.map((a) => a.actionId),
    read: target.roots.filter((r) => r.read).map((r) => r.rootId),
    write: [],
    export: [],
  };
}

export interface SetupInput {
  name: string;
  environment: string;
  os: 'Linux' | 'Windows';
  address: string;
  hostKey: string;
  services: string;
  restart: boolean;
}

export const EMPTY_SETUP: SetupInput = {
  name: '',
  environment: 'production',
  os: 'Linux',
  address: '',
  hostKey: '',
  services: '',
  restart: false,
};

const serviceList = (services: string) => [...new Set(services.split(/[\s,]+/).filter(Boolean))];

/** What still stops the files from being written, in the words of the fields. */
export function setupProblems(input: SetupInput): string[] {
  const problems: string[] = [];
  if (!input.name.trim() || input.name.trim().length > 64) problems.push('Name the server (up to 64 characters).');
  if (!input.environment.trim() || input.environment.trim().length > 64) problems.push('Name the environment.');
  if (!/^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-fA-F:.]+\]):\d{1,5}$/.test(input.address.trim()))
    problems.push('Enter the server’s IP address and port, such as 10.0.0.5:22. A host name does not work.');
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(input.hostKey.trim()))
    problems.push('Paste the host key fingerprint, which starts with SHA256:.');
  const services = serviceList(input.services);
  if (services.length > 64 || services.some((s) => !/^[a-zA-Z0-9_-]{1,64}$/.test(s)))
    problems.push('Service names use letters, digits, - and _ (leave out “.service”).');
  return problems;
}

/**
 * The runner's configuration and the server's helper policy, built in the browser. Only paths to key
 * files appear: the keys are made and stay on the operator's machines, and nothing here is sent.
 */
export function setupFiles(gateway: string, input: SetupInput) {
  const name = input.name.trim();
  const services = serviceList(input.services);
  const windows = input.os === 'Windows';
  const targetId =
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'server';
  const actions = [
    { actionId: 'system.summary' },
    { actionId: 'disk.usage' },
    ...(services.length
      ? [
          { actionId: 'service.status', services },
          ...(input.restart ? [{ actionId: 'service.restart', services }] : []),
        ]
      : []),
  ];
  const runner = {
    gateway,
    targets: [
      {
        targetId,
        alias: name,
        environment: input.environment.trim(),
        os: input.os,
        address: input.address.trim(),
        hostKey: input.hostKey.trim(),
        roots: [],
        sftp: {},
        helper: { user: 'agentkit', identityFile: '/etc/agentkit/operations' },
        actions,
      },
    ],
  };
  const helper = {
    summary: true,
    disk: true,
    services: Object.fromEntries(services.map((s) => [s, { name: s, restart: input.restart }])),
  };
  const binary = windows ? 'C:\\agentkit\\ssh-runner.exe' : '/usr/local/bin/ssh-runner';
  const policy = windows ? 'C:\\agentkit\\helper.json' : '/etc/agentkit/helper.json';
  const sshd = [
    'Match User agentkit',
    `    ForceCommand ${binary} helper ${policy}`,
    '    PasswordAuthentication no',
    '    AllowTcpForwarding no',
    '    AllowAgentForwarding no',
    '    X11Forwarding no',
    '    PermitTTY no',
    '    PermitTunnel no',
  ].join('\n');
  return {
    runner: JSON.stringify(runner, null, 2),
    helper: JSON.stringify(helper, null, 2),
    sshd,
    policy,
  };
}
