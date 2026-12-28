import { failed, type GitHubDeliveryRpc } from './protocol.js';

export type {
  CheckResult,
  CloneTarget,
  Delivered,
  DeliverRequest,
  DeliveryFailure,
  FailureReason,
  GitHubDeliveryRpc,
  InspectRequest,
  PullRequest,
  ReadPinnedRequest,
  ReconcileRequest,
  ResolveRequest,
  UpdateRequest,
} from './protocol.js';
export { DELIVERY_LIMITS } from './protocol.js';

/**
 * The delivery entrypoint, with a lost service binding reported like every other failure. A lost
 * `deliver` may still have published, so its outcome is unknown.
 */
export function createGitHubDelivery(service: GitHubDeliveryRpc): GitHubDeliveryRpc {
  const lost = () => failed('unavailable', 'The GitHub Worker did not answer');
  return {
    readPinned: (request) =>
      service.readPinned(request).catch(() => failed('unavailable', 'The GitHub Worker did not answer', null, false)),
    resolve: (request) => service.resolve(request).catch(lost),
    deliver: (request, mayPublish) => service.deliver(request, mayPublish).catch(() => failed('outcome_unknown')),
    update: (request, mayPublish) => service.update(request, mayPublish).catch(() => failed('outcome_unknown')),
    reconcile: (request) => service.reconcile(request).catch(lost),
    inspect: (request) => service.inspect(request).catch(lost),
  };
}
