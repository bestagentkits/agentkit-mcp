import type { UpstreamCredential } from '../upstream/credential.js';
import { keyElsewhere, originOf } from './key-host.js';
import type { RestEnvironment } from './model.js';
import { credentialPlacement } from './rest-catalog.js';

/**
 * Whether a workspace member's own credential may stand in for the owner's in one environment of a
 * shared collection (ADR 0039): the owner's credential declares where a credential travels (its
 * type and header names), and a member's must travel exactly there. An environment whose
 * credential is `none`, or that holds none, declares no placement at all, so no member credential
 * fits it: it would add headers the reviewed definition never declared. Checked when a member sets
 * their credential and again before every call, because the owner may change theirs in between.
 */

export interface MemberCredentialProblem {
  code: 'credential_not_declared' | 'credential_mismatch' | 'auth_required';
  message: string;
  hint: string;
}

export function memberCredentialProblem(
  declared: UpstreamCredential | null,
  member: UpstreamCredential,
  environment: Pick<RestEnvironment, 'name' | 'baseUrl' | 'hasCredential' | 'keyOrigins'>,
): MemberCredentialProblem | null {
  const environmentName = environment.name;
  if (!declared && keyElsewhere(environment)) {
    return {
      code: 'auth_required',
      message: `The collection's own credential for environment "${environmentName}" was entered for another host than ${originOf(environment.baseUrl)}, so nothing says yet how a credential travels there`,
      hint: 'Ask the collection owner to check the host and set the credential of this environment again; then set yours.',
    };
  }
  if (!declared || declared.type === 'none') {
    return {
      code: 'credential_not_declared',
      message: `Environment "${environmentName}" of this shared collection declares no credential, so a member credential has nowhere to travel`,
      hint: 'Remove your credential for this environment; calls in it send none. Ask the collection owner if the API needs one.',
    };
  }
  if (JSON.stringify(credentialPlacement(declared)) !== JSON.stringify(credentialPlacement(member))) {
    return {
      code: 'credential_mismatch',
      message: `Your credential for environment "${environmentName}" does not travel the way the collection declares`,
      hint: 'Set a credential of the same type (and header names) as the collection uses.',
    };
  }
  return null;
}
