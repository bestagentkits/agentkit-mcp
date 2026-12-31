/**
 * Every refusal the module answers, with what happened and what to do next. The text is fixed: it
 * never names an address, account, path, host key, credential or another person's data, so a refusal
 * is safe to show to any caller. `check` accepts only these codes, so a new one needs its words here.
 */
export const SSH_ERRORS = {
  action_denied: {
    message: 'This app may not run that action on this server.',
    remediation:
      'Use an actionId and, for service actions, a serviceId listed by ssh_list_targets. If it is missing, ask the owner to grant it on the console SSH page.',
  },
  artifacts_unavailable: {
    message: 'File transfer is not available on this gateway.',
    remediation: 'Ask the gateway operator to enable artifact storage. Other SSH tools still work.',
  },
  audit_unavailable: {
    message: 'The audit record could not be written, so nothing was done.',
    remediation: 'Retry later. For a change, reuse the same idempotencyKey.',
    retryable: true,
  },
  authorization_grant_required: {
    message: 'This sign-in carries no OAuth grant for a client app.',
    remediation: 'Connect through an OAuth client that signs a person in and issues client_id and grant_id claims.',
  },
  content_refused: {
    message: 'The file content is not an accepted type.',
    remediation: 'Archives, executables and active content are refused. Do not rename or encode the file to pass.',
  },
  definition_changed: {
    message: 'The action is no longer the version that was reviewed.',
    remediation: 'Refresh the page, review the current version and choose again.',
  },
  empty_grant: {
    message: 'The grant has no permission in it.',
    remediation: 'Choose at least one action or folder.',
  },
  expired: {
    message: 'The job passed its deadline before this request.',
    remediation: 'Read the job receipt. Submit a new request only if the change did not happen.',
  },
  file_changed: {
    message: 'The staged file changed after it was approved.',
    remediation: 'Stage the file again and submit a new request with a new idempotencyKey.',
  },
  file_integrity_failed: {
    message: 'The file does not match its recorded digest.',
    remediation: 'Stop and report an integrity failure. Read the file again before any further change.',
  },
  file_not_found: {
    message: 'No unexpired file with that id belongs to this app and sign-in.',
    remediation: 'Files last one hour and only for the grant that made them. Stage or download it again.',
  },
  idempotency_conflict: {
    message: 'This idempotencyKey already belongs to a different request.',
    remediation: 'Fetch the earlier job, or use a new idempotencyKey only for a new intent.',
  },
  idempotency_key_required: {
    message: 'This action runs without asking, so it needs an idempotencyKey to never run twice by accident.',
    remediation:
      'Call again with an idempotencyKey of 8 to 128 characters that is new for this intent, and keep it for retries.',
  },
  insufficient_scope: {
    message: 'The sign-in does not have the permission this needs.',
    remediation: 'Sign in again and allow the matching ssh: scope. Agent apps must not hold ssh:manage or ssh:approve.',
  },
  invalid_grant: {
    message: 'The grant is not valid.',
    remediation: 'Use the client ID of another app than this console and an end time within one year.',
  },
  invalid_pairing: {
    message: 'The pairing code is wrong, used or older than ten minutes.',
    remediation: 'Get a new pairing code on the console SSH page.',
  },
  invalid_path: {
    message: 'That path is not allowed for this tool.',
    remediation: 'Use a relative path inside the folder. "." is only for listing.',
  },
  invalid_proof: {
    message: 'The runner signature could not be verified.',
    remediation: 'Check the runner clock and pairing.',
  },
  invalid_request: {
    message: 'The request does not match the tool or API schema.',
    remediation: 'Check the field names and limits in the input schema.',
  },
  invalid_state: {
    message: 'The job is not waiting for this step.',
    remediation: 'Read the job receipt. Do not repeat a change.',
  },
  job_not_found: {
    message: 'No job with that id belongs to this app and sign-in.',
    remediation: 'Follow a job with the same sign-in that created it. Access may also have been revoked.',
  },
  missing_file: {
    message: 'The runner reported a download without its file.',
    remediation: 'Update the runner and submit a new request.',
  },
  not_queued: {
    message: 'The job is not queued.',
    remediation: 'Poll for the next job.',
  },
  path_denied: {
    message: 'This app may not do that in this folder.',
    remediation:
      'Use a rootId from ssh_list_targets whose read, write or export is true. If it is missing, ask the owner to grant it.',
  },
  policy_denied: {
    message: 'The request is not allowed.',
    remediation: 'Check what this app was granted with ssh_list_targets.',
  },
  replace_denied: {
    message: 'Replacing files is not granted for this folder.',
    remediation:
      'Create a new file with mode "create", or ask the owner to grant replace on a managed folder that supports it.',
  },
  replayed_proof: {
    message: 'This signed request was already used.',
    remediation: 'Sign a new request with a new nonce.',
  },
  result_expired: {
    message: 'The stored plan or result is no longer readable.',
    remediation: 'Results are kept for one hour. Run the read again.',
  },
  right_not_offered: {
    message: 'A chosen permission is not offered by this server or not part of this grant.',
    remediation: 'Refresh the page and choose only what is listed. Export and replace also need read.',
  },
  runner_unavailable: {
    message: 'This runner is not active.',
    remediation: 'Activate it on the console SSH page, or pair it again.',
  },
  separation_of_duties: {
    message: 'Only the gateway console, without agent permissions, can do this.',
    remediation: 'Sign in to the console as the owner. An agent cannot manage or approve its own SSH access.',
  },
  service_denied: {
    message: 'The chosen services do not fit every chosen service action.',
    remediation: 'Pick services that every selected service action offers.',
  },
  ssh_unavailable: {
    message: 'SSH is temporarily unavailable.',
    remediation: 'Retry later. For a change, check the job first or reuse the same idempotencyKey.',
    retryable: true,
  },
  state_changed: {
    message: 'The state changed before this could be saved, or a limit was reached.',
    remediation:
      'Refresh and check access, open jobs (at most 32) and existing grants (one per app and server), then try again.',
    retryable: true,
  },
  target_not_found: {
    message: 'No server with that id is granted to this app.',
    remediation:
      'Call ssh_list_targets. The grant may be missing, expired or revoked, the runner inactive, or all agents stopped.',
  },
  too_large: {
    message: 'The data is larger than the limit.',
    remediation: 'Files are at most 1 MiB and text excerpts 64 KiB.',
  },
  unexpected_file: {
    message: 'The runner attached a file where none belongs.',
    remediation: 'Update the runner.',
  },
} as const satisfies Record<string, { message: string; remediation: string; retryable?: boolean }>;

export type SshErrorCode = keyof typeof SSH_ERRORS;

export function explain(code: SshErrorCode): { message: string; remediation: string; retryable: boolean } {
  return { retryable: false, ...SSH_ERRORS[code] };
}
