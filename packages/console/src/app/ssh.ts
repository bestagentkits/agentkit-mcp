export interface SshTarget {
  targetId: string;
  alias: string;
  environment: string;
  os: string;
  hostKey: string;
  roots: { rootId: string; read: boolean; write: boolean; export: boolean }[];
  actions: { actionId: string; services?: string[] }[];
}

export interface SshRights {
  actions: string[];
  services?: string[];
  read: string[];
  write: string[];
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
  grants: (SshRights & { grantId: string; targetId: string; clientId: string; expiresAt: number })[];
  jobs: {
    jobId: string;
    tool: string;
    targetId: string;
    clientId: string;
    status: string;
    createdAt: number;
    traceId: string;
    plan?: object;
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
  const services = serviceOptions(target, data)?.filter((id) => data.getAll('services').includes(id));
  return {
    ...(services ? { services } : {}),
    actions: target.actions.filter((a) => data.getAll('actions').includes(a.actionId)).map((a) => a.actionId),
    read: [...new Set([...roots('read'), ...exportRoots])],
    write: roots('write'),
    export: exportRoots,
  };
}
