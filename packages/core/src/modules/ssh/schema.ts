import type { Migration } from '../../store/sql.js';

// The issuer is part of the tenant key. Changing it cannot silently adopt an old subject.
export const sshMigration: Migration = {
  id: '0094_ssh',
  statements: [
    'CREATE TABLE IF NOT EXISTS ssh_checks(applied INTEGER CONSTRAINT ssh_affected CHECK(applied=1))',
    'CREATE TABLE IF NOT EXISTS ssh_pairings (digest TEXT PRIMARY KEY, issuer TEXT NOT NULL, owner TEXT NOT NULL, expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS ssh_nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)',
    'CREATE INDEX IF NOT EXISTS ssh_nonce_ttl ON ssh_nonces(expires)',
    `CREATE TABLE IF NOT EXISTS ssh_runners (
 id TEXT PRIMARY KEY, issuer TEXT NOT NULL, owner TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE,
 status TEXT NOT NULL, targets TEXT NOT NULL, last_seen INTEGER NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS ssh_runner_owner ON ssh_runners(issuer,owner,status)',
    `CREATE TABLE IF NOT EXISTS ssh_grants (
 id TEXT PRIMARY KEY, issuer TEXT NOT NULL, owner TEXT NOT NULL, client TEXT NOT NULL, runner TEXT NOT NULL,
 target TEXT NOT NULL, rights TEXT NOT NULL, expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`,
    'CREATE UNIQUE INDEX IF NOT EXISTS ssh_active_target ON ssh_grants(issuer,owner,client,target) WHERE revoked=0',
    `CREATE TABLE IF NOT EXISTS ssh_jobs (
 id TEXT PRIMARY KEY, issuer TEXT NOT NULL, owner TEXT NOT NULL, client TEXT NOT NULL, oauth TEXT NOT NULL,
 grant_id TEXT NOT NULL, runner TEXT NOT NULL, target TEXT NOT NULL, tool TEXT NOT NULL, action_id TEXT, effect TEXT NOT NULL,
 idem TEXT NOT NULL, request_hash TEXT NOT NULL, digest TEXT NOT NULL, observation TEXT, plan TEXT, status TEXT NOT NULL, created INTEGER NOT NULL,
 deadline INTEGER NOT NULL, trace TEXT NOT NULL, decision TEXT, decided INTEGER, sent INTEGER,
 finished INTEGER, answer TEXT, code TEXT, UNIQUE(issuer,owner,client,oauth,idem))`,
    // Bulk stop, expiry and revocation must also leave per-job evidence, even without a live request.
    `CREATE TRIGGER IF NOT EXISTS ssh_job_interrupted AFTER UPDATE OF status ON ssh_jobs
 WHEN OLD.finished IS NULL AND NEW.finished IS NOT NULL AND NEW.answer IS NULL
 AND NEW.code IN ('revoked','stopped_by_owner','expired','outcome_unknown')
 BEGIN
 INSERT INTO audit_events(id,at,subject,client_id,principal_kind,action,target,outcome,detail,retention_class)
 VALUES(lower(hex(randomblob(16))),NEW.finished,NEW.owner,NEW.client,'system','ssh.job.interrupted',NEW.id,'error',
 json_object('traceId',NEW.trace,'code',NEW.code,'outcomeUnknown',json(CASE WHEN NEW.status='outcome_unknown' THEN 'true' ELSE 'false' END)),'security');
 END`,
    'CREATE INDEX IF NOT EXISTS ssh_queue ON ssh_jobs(runner,status,created)',
    'CREATE INDEX IF NOT EXISTS ssh_history ON ssh_jobs(issuer,owner,created)',
    `CREATE TABLE IF NOT EXISTS ssh_files (
 id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, oauth TEXT NOT NULL, direction TEXT NOT NULL,
 object_key TEXT NOT NULL UNIQUE, sha TEXT NOT NULL, expires INTEGER NOT NULL, job_id TEXT UNIQUE)`,
    'CREATE INDEX IF NOT EXISTS ssh_file_ttl ON ssh_files(expires)',
  ],
};

// A standing approval belongs to one grant, action and service. Revoking keeps the row, so a receipt
// that names it stays explainable.
export const sshPreapprovalMigration: Migration = {
  id: '0096_ssh_preapproval',
  columns: [{ table: 'ssh_jobs', column: 'preapproval', definition: 'TEXT' }],
  statements: [
    `CREATE TABLE IF NOT EXISTS ssh_preapprovals (
 id TEXT PRIMARY KEY, issuer TEXT NOT NULL, owner TEXT NOT NULL, grant_id TEXT NOT NULL, action_id TEXT NOT NULL,
 service TEXT NOT NULL, definition TEXT NOT NULL, client TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER)`,
    'CREATE UNIQUE INDEX IF NOT EXISTS ssh_preapproval_active ON ssh_preapprovals(grant_id,action_id,service) WHERE revoked IS NULL',
  ],
};
