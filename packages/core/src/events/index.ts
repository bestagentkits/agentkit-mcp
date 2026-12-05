import type { DestinationPolicy } from '../net/destination-policy.js';
import type { SqlDatabase } from '../store/sql.js';
import type { CredentialVault } from '../upstream/credential-vault.js';
import { createSubscriptionStore } from './subscription-store.js';
import { createEventDelivery } from './webhook-delivery.js';

export {
  deriveEventId,
  EVENT_SCHEMA_VERSION,
  EVENT_TYPE_NAMES,
  EVENT_TYPES,
  type EventType,
  eventCatalog,
  MAX_TOOLS_PER_SCHEMA_EVENT,
} from './event-types.js';
export {
  approvalRequiredEvent,
  type ConnectionFailureFact,
  DEFAULT_EVENT_TTL_MS,
  type EventWrite,
  eventStatements,
  MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION,
  type PendingApprovalFact,
  serverDisconnectedEvent,
  type ToolSchemaChange,
  toolSchemaChangedEvent,
} from './outbox.js';
export {
  DELIVERY_STATUSES,
  type DeliveryStatus,
  deliveryView,
  EVENT_RETENTION_MS,
  MAX_SUBSCRIPTIONS_PER_OWNER,
  PENDING_SUBSCRIPTION_TTL_MS,
  redactWebhookUrl,
  type SubscriptionStatus,
  type SubscriptionView,
  subscriptionView,
} from './subscription-store.js';
export {
  checkWebhookUrl,
  DEFAULT_DELIVERIES_PER_RUN,
  DELIVERIES_PER_OWNER_PER_RUN,
  EVENT_DELIVERY_COST,
  EVENT_DELIVERY_STEP_COST,
  type EventDeliveryResult,
  type EventDispatchResult,
  type EventPurgeMode,
  eventRetentionCost,
  IMMEDIATE_RETRY_DELAY_MS,
  MAX_DELIVERIES_PER_RUN,
  MAX_DELIVERY_ATTEMPTS,
  MAX_WEBHOOK_URL_LENGTH,
  RETRY_BASE_MS,
  WEBHOOK_TIMEOUT_MS,
  WebhookUrlRefusedError,
} from './webhook-delivery.js';
export {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  generateWebhookSecret,
  signWebhook,
  verifyWebhook,
  WEBHOOK_SECRET_PREFIX,
  type WebhookHeaders,
  type WebhookVerification,
} from './webhook-signature.js';

export interface EventsServiceDeps {
  db: SqlDatabase;
  vault: CredentialVault;
  policy: DestinationPolicy;
  fetch?: typeof fetch;
  now: () => number;
  /** This instance's public origin, named as `source` in every envelope. */
  source: string;
  /** Waits before an immediate retry; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** The MCP Events webhook gateway of one runtime: subscriptions, verification and delivery. */
export function createEventsService(deps: EventsServiceDeps) {
  const subscriptions = createSubscriptionStore(deps.db, deps.vault, deps.now);
  const delivery = createEventDelivery({
    db: deps.db,
    subscriptions,
    policy: deps.policy,
    now: deps.now,
    source: deps.source,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  });
  return {
    subscriptions,
    verify: delivery.verify,
    deliverDue: delivery.deliverDue,
    deliverEvents: delivery.deliverEvents,
    policy: delivery.policy,
  };
}

export type EventsService = ReturnType<typeof createEventsService>;
