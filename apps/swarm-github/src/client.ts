import { failed, type GitHubConnectionRpc, type GitHubDeliveryRpc } from './protocol.js';

export type {
  AuthorizeRequest,
  CheckResult,
  CloneTarget,
  ConfirmRequest,
  Delivered,
  DeliverRequest,
  DeliveryFailure,
  FailureReason,
  GitHubConnectionRpc,
  GitHubDeliveryRpc,
  IdentifyRequest,
  InspectRequest,
  PullRequest,
  ReconcileRequest,
  ResolveForRequest,
  ResolveRequest,
} from './protocol.js';
export { DELIVERY_LIMITS } from './protocol.js';

/**
 * The delivery entrypoint, with a lost service binding reported like every other failure. A lost
 * `deliver` may still have published, so its outcome is unknown.
 */
export function createGitHubDelivery(service: GitHubDeliveryRpc): GitHubDeliveryRpc {
  const lost = () => failed('unavailable', 'The GitHub Worker did not answer');
  return {
    resolve: (request) => service.resolve(request).catch(lost),
    deliver: (request) => service.deliver(request).catch(() => failed('outcome_unknown')),
    reconcile: (request) => service.reconcile(request).catch(lost),
    inspect: (request) => service.inspect(request).catch(lost),
  };
}

/** The connection entrypoint, with a lost service binding reported like every other failure. */
export function createGitHubConnection(service: GitHubConnectionRpc): GitHubConnectionRpc {
  const lost = () => failed('unavailable', 'The GitHub Worker did not answer', null, false);
  return {
    authorizeUrl: (request) => service.authorizeUrl(request).catch(lost),
    identify: (request) => service.identify(request).catch(lost),
    resolve: (request) => service.resolve(request).catch(lost),
    confirm: (request) => service.confirm(request).catch(lost),
  };
}
