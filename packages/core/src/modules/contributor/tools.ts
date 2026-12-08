import * as z from 'zod/v4';
import { SCOPES } from '../../auth/scopes.js';
import {
  changeTool,
  confirmedTool,
  pageQuery,
  pageSchema,
  readTool,
  type ToolSpec,
  uuidSchema,
} from '../first-party-api/tool-kit.js';

/**
 * The `contributor_*` tools: one per Contributor API operation (`/api/v1/contributor/**`). The API
 * keeps the program: eligibility, scoring, tiers, review, pilot flags and revenue. Nothing here
 * reviews, awards points, changes a tier or grants access. Accepting the agreement, applying and
 * linking GitHub or Discord stay on the website (`apply` and `website` links). There is no evidence
 * submission tool (contributions come from verified sources and admin review) and no mission claim
 * or single-mission read (the API has neither).
 */

const S = SCOPES;
const HANDOFF =
  'Website-only actions come back as a WebsiteHandoff link ({ kind: "website", url, requiresHumanApproval: true, action }); give the person the link, never try to perform them.';
const PILOT = 'Pilot members only: answers feature_disabled when the pilot is off on this deployment.';

/** Strings are trimmed and bounded as the API checks them, so a refusal names the argument here. */
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const isHttpUrl = (value: string) => {
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
};
const httpUrl = z.string().trim().url().max(2000).refine(isHttpUrl, 'URL must start with http:// or https://');
/** Channels whose submission is an article body; the others link to a published post. */
const ARTICLE_CHANNELS: readonly string[] = ['blog', 'guide'];

export const CONTRIBUTOR_TOOLS: readonly ToolSpec[] = [
  readTool({
    name: 'contributor_get_overview',
    title: 'Get Contributor Overview',
    description: `Your Contributor Program status: eligibility, application, membership, Contributor tier (points based, independent of the referral tier), current period and weekly progress, verified GitHub access, Discord link, benefits, agreement and pilot flag. benefits.commissionRatePercent is present only with account:financial:read. ${HANDOFF}`,
    inputSchema: z.object({}),
    scopes: [S.contributorRead],
    optionalScopes: [S.accountFinancialRead],
    request: () => ({ path: '' }),
  }),
  readTool({
    name: 'contributor_check_eligibility',
    title: 'Check Contributor Eligibility',
    description: 'Whether your account may apply to the Contributor Program, and why not.',
    inputSchema: z.object({}),
    scopes: [S.contributorRead],
    request: () => ({ path: '/eligibility' }),
  }),
  readTool({
    name: 'contributor_get_application',
    title: 'Get Contributor Application',
    description: `Your application status, eligibility and the agreement in force, with the website link to apply (accepting the agreement and linking GitHub happen there). ${HANDOFF}`,
    inputSchema: z.object({}),
    scopes: [S.contributorRead],
    request: () => ({ path: '/application' }),
  }),
  readTool({
    name: 'contributor_get_scoring_policy',
    title: 'Get Scoring Policy',
    description:
      'The scoring rules, tier thresholds and agreement version in force. Each rule set names its source (stored/config is live policy, builtin/default is the fallback in force); use these values, never assumed thresholds.',
    inputSchema: z.object({}),
    scopes: [S.contributorRead],
    request: () => ({ path: '/policy' }),
  }),
  readTool({
    name: 'contributor_list_contributions',
    title: 'List Contributions',
    description:
      'Your contributions and their review status. points stays null until a contribution is accepted: pending is not accepted.',
    inputSchema: z.object({
      ...pageSchema,
      status: z.enum(['pending', 'accepted', 'rejected', 'reverted']).optional(),
      period: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional()
        .describe('Month as YYYY-MM.'),
    }),
    scopes: [S.contributorRead],
    request: (input) => ({ path: '/contributions', query: pageQuery(input) }),
  }),
  readTool({
    name: 'contributor_list_periods',
    title: 'List Contributor Periods',
    description:
      'Your monthly points, qualified and target tier, decision and whether the month is finalized. eligibleRevenue is present only with account:financial:read.',
    inputSchema: z.object(pageSchema),
    scopes: [S.contributorRead],
    optionalScopes: [S.accountFinancialRead],
    request: (input) => ({ path: '/periods', query: pageQuery(input) }),
  }),
  readTool({
    name: 'contributor_list_missions',
    title: 'List Missions',
    description: `Open missions on the approved mission board. Missions have no claim and carry no points. ${PILOT}`,
    inputSchema: z.object(pageSchema),
    scopes: [S.contributorRead],
    request: (input) => ({ path: '/missions', query: pageQuery(input) }),
  }),
  readTool({
    name: 'contributor_list_publications',
    title: 'List Publications',
    description: `Your submissions to the official publishing queue and their review status. ${PILOT}`,
    inputSchema: z.object(pageSchema),
    scopes: [S.contributorRead],
    request: (input) => ({ path: '/publications', query: pageQuery(input) }),
  }),
  changeTool({
    name: 'contributor_propose_mission',
    title: 'Propose Mission',
    description: `Propose a mission for admin review. It starts \`proposed\` and opens only after review. Needs an active membership. Show the proposal to the person before sending it. ${PILOT}`,
    inputSchema: z.object({
      title: text(3, 200),
      description: text(1, 4000),
      expectedResult: text(1, 2000),
      evidenceType: text(1, 200),
      estimatedMinutes: z.number().int().min(1).max(10_000),
      eventType: z.enum(['code', 'tests', 'docs', 'bug_report', 'skillx_release', 'support']),
    }),
    scopes: [S.contributorWrite],
    request: (body) => ({ method: 'POST', path: '/missions', body }),
  }),
  changeTool({
    name: 'contributor_submit_publication',
    title: 'Submit Publication',
    description: `Submit your own piece for admin review; an admin reviews and posts it, never the author, and the queue is not direct publishing. Social channels (facebook_vi, x_en, both) need contentUrl; blog and guide need bodyMarkdown and may carry an excerpt. Needs an active membership. Show the submission to the person before sending it. ${PILOT}`,
    inputSchema: z.object({
      title: text(3, 300),
      channel: z.enum(['facebook_vi', 'x_en', 'both', 'blog', 'guide']),
      contentUrl: httpUrl.optional().describe('http(s) link to the piece; required for social channels.'),
      bodyMarkdown: text(1, 100_000).optional().describe('Article body in Markdown; blog and guide only.'),
      excerpt: text(1, 500).optional().describe('Short summary; blog and guide only.'),
    }),
    scopes: [S.contributorWrite],
    // The API's channel rules, in the same order and with the same paths.
    validate: ({ channel, contentUrl, bodyMarkdown, excerpt }) => {
      const article = ARTICLE_CHANNELS.includes(channel);
      if (article && !bodyMarkdown) {
        return { path: 'bodyMarkdown', message: 'Blog and guide submissions need the article body in Markdown' };
      }
      if (!article && !contentUrl) return { path: 'contentUrl', message: 'A content URL is required for this channel' };
      if (!article && (bodyMarkdown || excerpt)) {
        return { path: 'bodyMarkdown', message: 'Only blog and guide submissions carry a Markdown body' };
      }
      return undefined;
    },
    request: (body) => ({ method: 'POST', path: '/publications', body }),
  }),
  confirmedTool({
    name: 'contributor_withdraw_publication',
    title: 'Withdraw Publication',
    description: `Withdraw one of your submissions that is still awaiting review (to change it, withdraw and submit again). ${PILOT}`,
    inputSchema: z.object({ publicationId: uuidSchema('Publication id from contributor_list_publications.') }),
    scopes: [S.contributorWrite],
    path: ({ publicationId }) => `/publications/${encodeURIComponent(publicationId)}/withdraw`,
  }),
];
