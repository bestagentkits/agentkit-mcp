import * as z from 'zod/v4';
import { SCOPES, type Scope } from '../../auth/scopes.js';
import {
  changeTool,
  confirmedTool,
  pageQuery,
  pageSchema,
  readTool,
  type ToolSpec,
  tool,
  uuidSchema,
  WRITE,
} from '../first-party-api/tool-kit.js';

/**
 * The `account_*` tools: one per Account API operation (`/api/v1/account/**`). The API stays the
 * authority for every figure, eligibility, price and policy; the gateway validates the input shape
 * and passes the answer through. Website-only actions (payments, refunds, payouts, bank or KYC
 * data, raw license keys, API key creation or reveal, downloads, account deletion) have no tool: the
 * reads return the API's `WebsiteHandoff` link for them, which the person opens and approves there.
 */

const S = SCOPES;
const FINANCIAL: readonly Scope[] = [S.accountFinancialRead];
const HANDOFF =
  'Website-only actions come back as a WebsiteHandoff link ({ kind: "website", url, requiresHumanApproval: true, action }); give the person the link, never try to perform them.';
const MONEY =
  'Money is { value, currency, unit: "minor" } in integer minor units, exactly as the API returns it; never estimate or recompute it.';

const orderId = uuidSchema('Order id from account_list_orders.');
const teamId = uuidSchema('Team id from account_list_teams.');
/** A team name, trimmed and bounded as the API checks it. */
const teamName = z.string().trim().min(1).max(100).describe('Team name, 1-100 characters after trimming.');

export const ACCOUNT_TOOLS: readonly ToolSpec[] = [
  readTool({
    name: 'account_get_overview',
    title: 'Get Account Overview',
    description: `Your AgentKit account: profile, kit entitlements and summary counts (orders, teams owned and joined), plus a link to the dashboard. ${HANDOFF}`,
    inputSchema: z.object({}),
    scopes: [S.accountRead],
    request: () => ({ path: '' }),
  }),
  readTool({
    name: 'account_get_entitlements',
    title: 'Get Kit Entitlements',
    description: 'The registry kit ids your account is entitled to.',
    inputSchema: z.object({}),
    scopes: [S.accountRead],
    request: () => ({ path: '/entitlements' }),
  }),
  readTool({
    name: 'account_list_orders',
    title: 'List Orders',
    description: `Your completed, paid and refunded orders, newest first, each with its refund eligibility (eligible, reason, daysRemaining) and, when eligible, the website link to request a refund. \`amount\` is present only when you granted account:financial:read. ${MONEY} ${HANDOFF}`,
    inputSchema: z.object({ ...pageSchema, status: z.enum(['completed', 'paid', 'refunded']).optional() }),
    scopes: [S.accountRead],
    optionalScopes: FINANCIAL,
    request: (input) => ({ path: '/orders', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_get_order',
    title: 'Get Order',
    description: `One of your orders with its refund eligibility. Requesting a refund stays on the website. ${MONEY} ${HANDOFF}`,
    inputSchema: z.object({ orderId }),
    scopes: [S.accountRead],
    optionalScopes: FINANCIAL,
    request: ({ orderId }) => ({ path: `/orders/${encodeURIComponent(orderId)}` }),
  }),
  readTool({
    name: 'account_get_update_status',
    title: 'Get Kit Update Status',
    description: `Kit update windows for a runtime and channel, with renewal list prices and the website link to renew. ${MONEY} ${HANDOFF}`,
    inputSchema: z.object({
      runtime: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]*$/)
        .max(64)
        .optional()
        .describe('Runtime id, e.g. claude-code (default).'),
      channel: z.enum(['stable', 'beta', 'dev']).optional().describe('Release channel (default stable).'),
    }),
    scopes: [S.accountRead],
    request: (input) => ({ path: '/updates', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_get_referrals',
    title: 'Get Referral Summary',
    description: `Your referral link, clicks, conversions, rates and referral tier (revenue based, independent of the Contributor tier). Never creates a referral code. Tier revenue and earnings are present only with account:financial:read. ${MONEY} ${HANDOFF}`,
    inputSchema: z.object({}),
    scopes: [S.accountRead],
    optionalScopes: FINANCIAL,
    request: () => ({ path: '/referrals' }),
  }),
  readTool({
    name: 'account_list_licenses',
    title: 'List Licenses',
    description: `Your app and kit licenses. App licenses show only the masked keyPreview; revealing or reissuing a key stays on the website (\`manage\`). ${HANDOFF}`,
    inputSchema: z.object(pageSchema),
    scopes: [S.accountLicensesRead],
    request: (input) => ({ path: '/licenses', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_list_downloads',
    title: 'List Kit Downloads',
    description: `Kit versions you may download: version, publish date, checksum and size. The download itself is a website action (\`download\`). ${HANDOFF}`,
    inputSchema: z.object(pageSchema),
    scopes: [S.accountLicensesRead],
    request: (input) => ({ path: '/downloads', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_list_upgrades',
    title: 'List Product Upgrades',
    description: `Your product upgrade history with each upgrade's website checkout link. ${MONEY} ${HANDOFF}`,
    inputSchema: z.object(pageSchema),
    scopes: [S.accountFinancialRead],
    request: (input) => ({ path: '/upgrades', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_get_upgrade',
    title: 'Get Product Upgrade',
    description: `One product upgrade with its status, expiry and website checkout link. ${MONEY} ${HANDOFF}`,
    inputSchema: z.object({ upgradeId: uuidSchema('Upgrade id from account_list_upgrades or a quote.') }),
    scopes: [S.accountFinancialRead],
    request: ({ upgradeId }) => ({ path: `/upgrades/${encodeURIComponent(upgradeId)}` }),
  }),
  readTool({
    name: 'account_list_eligible_upgrades',
    title: 'List Eligible Upgrades',
    description: `Indicative Bundle upgrade prices for your single-kit orders, or the reason an order cannot upgrade. Indicative only: account_create_upgrade_quote returns the binding price. ${MONEY}`,
    inputSchema: z.object({
      limit: z.number().int().min(1).max(20).optional().describe('Page size, 1-20 (default 10).'),
      offset: pageSchema.offset,
    }),
    scopes: [S.accountFinancialRead],
    request: (input) => ({ path: '/upgrades/eligible', query: pageQuery(input) }),
  }),
  tool({
    name: 'account_create_upgrade_quote',
    title: 'Create Upgrade Quote',
    description: `Create a binding upgrade quote for one of your orders, priced by the upgrade engine from the net actually paid. Paying it is a website handoff that expires with the quote. The result, and an error, carry the requestId used; after an unclear failure (timeout, transport error, 5xx), retry with that requestId, which returns the same quote (replayed: true). ${MONEY} ${HANDOFF}`,
    inputSchema: z.object({
      sourceOrderId: uuidSchema('Order id to upgrade, from account_list_eligible_upgrades or account_list_orders.'),
      targetProductType: z.enum(['combo']).optional().describe('Target product (default combo, the Bundle).'),
      requestId: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Optional UUID that makes this quote idempotent. Omit it for a new quote; the gateway generates one and returns it, in the result and in an error. Reuse it only to retry the same quote.',
        ),
    }),
    annotations: WRITE,
    scopes: [S.accountUpgradesWrite, S.accountFinancialRead],
    run: async (session, input, call) => {
      const requestId = input.requestId ?? crypto.randomUUID();
      call.attach({ requestId });
      const body: Record<string, string> = { sourceOrderId: input.sourceOrderId, requestId };
      if (input.targetProductType) body.targetProductType = input.targetProductType;
      const response = await session.call({ method: 'POST', path: '/upgrades/quotes', body });
      const result = response.body;
      return typeof result === 'object' && result !== null && !Array.isArray(result)
        ? { ...result, requestId }
        : { result, requestId };
    },
  }),
  readTool({
    name: 'account_list_commissions',
    title: 'List Commissions',
    description: `Your referral commission history, without any referee name, email or avatar. ${MONEY}`,
    inputSchema: z.object({
      ...pageSchema,
      status: z.enum(['all', 'pending', 'approved', 'paid', 'cancelled']).optional().describe('Default all.'),
    }),
    scopes: [S.accountFinancialRead],
    request: (input) => ({ path: '/commissions', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_get_payouts',
    title: 'Get Payouts',
    description: `Your commission balance, payout eligibility (with the minimum) and payout history. Requesting a payout and payout or bank details stay on the website (\`eligibility.request\`). ${MONEY} ${HANDOFF}`,
    inputSchema: z.object(pageSchema),
    scopes: [S.accountFinancialRead],
    request: (input) => ({ path: '/payouts', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_get_loyalty_offers',
    title: 'Get Loyalty Offers',
    description: `Your loyalty eligibility and offers. Claiming an offer is a website handoff that expires with it. ${MONEY} ${HANDOFF}`,
    inputSchema: z.object({}),
    scopes: [S.accountFinancialRead],
    request: () => ({ path: '/loyalty' }),
  }),
  readTool({
    name: 'account_list_teams',
    title: 'List Teams',
    description: 'Teams you own or belong to, with your role.',
    inputSchema: z.object(pageSchema),
    scopes: [S.accountTeamsRead],
    request: (input) => ({ path: '/teams', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_get_team',
    title: 'Get Team',
    description: 'One team with its capacity and member count. Team billing and seat purchases stay on the website.',
    inputSchema: z.object({ teamId }),
    scopes: [S.accountTeamsRead],
    request: ({ teamId }) => ({ path: `/teams/${encodeURIComponent(teamId)}` }),
  }),
  readTool({
    name: 'account_list_team_members',
    title: 'List Team Members',
    description:
      'Seats of a team. An owner also sees pending invitations and their expiry; a member sees active members only.',
    inputSchema: z.object({ teamId, ...pageSchema }),
    scopes: [S.accountTeamsRead],
    request: ({ teamId, ...page }) => ({
      path: `/teams/${encodeURIComponent(teamId)}/members`,
      query: pageQuery(page),
    }),
  }),
  changeTool({
    name: 'account_create_team',
    title: 'Create Team',
    description: 'Create a team you own.',
    inputSchema: z.object({ name: teamName }),
    scopes: [S.accountTeamsManage],
    request: ({ name }) => ({ method: 'POST', path: '/teams', body: { name } }),
  }),
  changeTool({
    name: 'account_rename_team',
    title: 'Rename Team',
    description: 'Rename a team you own.',
    inputSchema: z.object({ teamId, name: teamName }),
    scopes: [S.accountTeamsManage],
    idempotent: true,
    request: ({ teamId, name }) => ({ method: 'PATCH', path: `/teams/${encodeURIComponent(teamId)}`, body: { name } }),
  }),
  changeTool({
    name: 'account_invite_team_member',
    title: 'Invite Team Member',
    description:
      'Invite someone to a team you own: reserves a seat and emails the invitation. Grant at least one product access. `delivery` is `failed` when the seat is reserved but the email was not sent. Confirm the email address with the person first.',
    inputSchema: z.object({
      teamId,
      email: z.string().trim().email().max(320),
      hasEngineerAccess: z.boolean().optional().describe('Grant Engineer Kit access (default false).'),
      hasMarketingAccess: z.boolean().optional().describe('Grant Marketing Kit access (default false).'),
    }),
    scopes: [S.accountTeamsManage],
    // The API's rule: an invitation grants at least one product.
    validate: ({ hasEngineerAccess, hasMarketingAccess }) =>
      hasEngineerAccess || hasMarketingAccess
        ? undefined
        : { path: 'hasEngineerAccess', message: 'At least one product access is required' },
    request: ({ teamId, ...body }) => ({
      method: 'POST',
      path: `/teams/${encodeURIComponent(teamId)}/members`,
      body,
    }),
  }),
  confirmedTool({
    name: 'account_remove_team_member',
    title: 'Remove Team Member',
    description: 'Revoke an invitation or remove a member from a team you own.',
    inputSchema: z.object({ teamId, memberId: uuidSchema('Seat id from account_list_team_members.') }),
    scopes: [S.accountTeamsManage],
    path: ({ teamId, memberId }) =>
      `/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}/remove`,
  }),
  readTool({
    name: 'account_get_security_overview',
    title: 'Get Security Overview',
    description: `Counts of your active devices, CLI sessions, API keys and connected apps, for a security checkup. ${HANDOFF}`,
    inputSchema: z.object({}),
    scopes: [S.accountSecurityRead],
    request: () => ({ path: '/security' }),
  }),
  readTool({
    name: 'account_list_devices',
    title: 'List Devices',
    description: 'Your active AgentKit App devices.',
    inputSchema: z.object(pageSchema),
    scopes: [S.accountSecurityRead],
    request: (input) => ({ path: '/security/devices', query: pageQuery(input) }),
  }),
  confirmedTool({
    name: 'account_revoke_device',
    title: 'Revoke Device',
    description: 'Sign one of your devices out of the AgentKit App.',
    inputSchema: z.object({ deviceId: uuidSchema('Device id from account_list_devices.') }),
    scopes: [S.accountSecurityManage],
    path: ({ deviceId }) => `/security/devices/${encodeURIComponent(deviceId)}/revoke`,
  }),
  readTool({
    name: 'account_list_cli_sessions',
    title: 'List CLI Sessions',
    description: 'Your signed-in `ak` CLI devices.',
    inputSchema: z.object(pageSchema),
    scopes: [S.accountSecurityRead],
    request: (input) => ({ path: '/security/cli-sessions', query: pageQuery(input) }),
  }),
  confirmedTool({
    name: 'account_revoke_cli_session',
    title: 'Revoke CLI Session',
    description:
      'Sign one of your `ak` CLI devices out. The preview says (impact.revokesThisConnection) when it would end the session making this request.',
    inputSchema: z.object({ sessionId: uuidSchema('Session id from account_list_cli_sessions.') }),
    scopes: [S.accountSecurityManage],
    path: ({ sessionId }) => `/security/cli-sessions/${encodeURIComponent(sessionId)}/revoke`,
  }),
  readTool({
    name: 'account_list_api_keys',
    title: 'List API Keys',
    description: `Your API keys as metadata only: masked preview, usage, rate limit and vault access, never the key. Creating, revealing, rotating or deleting a key stays on the website (\`manage\`). ${HANDOFF}`,
    inputSchema: z.object(pageSchema),
    scopes: [S.accountSecurityRead],
    request: (input) => ({ path: '/security/api-keys', query: pageQuery(input) }),
  }),
  readTool({
    name: 'account_list_connected_apps',
    title: 'List Connected Apps',
    description: 'Apps holding a live OAuth grant to your account, with their scopes and expiry.',
    inputSchema: z.object(pageSchema),
    scopes: [S.accountSecurityRead],
    request: (input) => ({ path: '/security/connected-apps', query: pageQuery(input) }),
  }),
  confirmedTool({
    name: 'account_revoke_connected_app',
    title: 'Revoke Connected App',
    description:
      "Revoke an app's OAuth grant to your account. The preview says (impact.revokesThisConnection) when it would revoke the grant this connection uses.",
    inputSchema: z.object({ grantId: uuidSchema('Grant id from account_list_connected_apps.') }),
    scopes: [S.accountSecurityManage],
    path: ({ grantId }) => `/security/connected-apps/${encodeURIComponent(grantId)}/revoke`,
  }),
];
