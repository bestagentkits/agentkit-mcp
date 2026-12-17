import { stripHiddenCharacters } from '../../upstream/upstream-error.js';
import { entrySteps, isGroup, type WorkflowStep } from './workflow-model.js';
import type { StoredWorkflow } from './workflow-store.js';

/**
 * A saved workflow as SKILL.md text for agents (ADR 0030): what it does, its inputs, each step's
 * operation, argument template and condition, and how to run and resume it through
 * `mcp_run_workflow`. It is written only from the stored definition, which was refused at save time
 * when a literal looked like a credential, plus connection names; it never contains a credential,
 * a run's inputs or any step output.
 */

/** A skill name per the Agent Skills format: lowercase letters, digits and hyphens, at most 64. */
export function skillName(workflowName: string): string {
  const name = workflowName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  return name === '' ? 'workflow' : name;
}

/** One line of owner text, without characters that hide or reorder it and without line breaks. */
function line(text: string): string {
  return stripHiddenCharacters(text).replace(/\s+/g, ' ').trim();
}

/**
 * Owner text as one inline code span: on one line, delimited by a backtick run longer than any
 * inside it (padded with spaces when it starts or ends with a backtick), so the text cannot close
 * the span or start a new line of the skill.
 */
function code(text: string): string {
  const value = line(text);
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((match) => match[0].length));
  const marker = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') || value === '' ? ' ' : '';
  return `${marker}${pad}${value}${pad}${marker}`;
}

/** A JSON code block whose fence is longer than any backtick run inside it, so text cannot close it. */
function fence(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  const longest = Math.max(0, ...[...json.matchAll(/`+/g)].map((match) => match[0].length));
  const marker = '`'.repeat(Math.max(3, longest + 1));
  return [`${marker}json`, json, marker].join('\n');
}

function stepLines(step: WorkflowStep, serverName: (step: WorkflowStep) => string, indent: string): string[] {
  const lines = [`${indent}- \`${step.id}\`: call \`${step.tool}\` on server ${code(serverName(step))}.`];
  const args = Object.keys(step.arguments).length > 0;
  if (args) lines.push(`${indent}  Arguments (\`{"$ref": ...}\` is filled from inputs or earlier steps):`, '');
  if (args)
    lines.push(
      ...fence(step.arguments)
        .split('\n')
        .map((text) => `${indent}  ${text}`),
      '',
    );
  if (step.when !== undefined) {
    lines.push(`${indent}  Runs only when this condition holds (otherwise it is skipped):`, '');
    lines.push(
      ...fence(step.when)
        .split('\n')
        .map((text) => `${indent}  ${text}`),
      '',
    );
  }
  return lines;
}

/** The SKILL.md text of `workflow`; `serverName` names a step's connection (its id when unknown). */
export function workflowSkill(workflow: StoredWorkflow, serverName: (step: WorkflowStep) => string): string {
  const name = skillName(workflow.name);
  const summary = line(workflow.description) || `Run the saved gateway workflow ${workflow.name}.`;
  const description = `${summary} Runs through the AgentKit MCP gateway with mcp_run_workflow (workflow "${workflow.name}").`;
  const properties = (workflow.definition.inputs.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(
    Array.isArray(workflow.definition.inputs.required) ? (workflow.definition.inputs.required as unknown[]) : [],
  );
  const inputs = Object.entries(properties).map(([key, schema]) => {
    const about = typeof schema?.description === 'string' ? ` ${line(schema.description)}` : '';
    const type = typeof schema?.type === 'string' ? line(schema.type) : 'any';
    return `- ${code(key)} (${type}${required.has(key) ? ', required' : ''}).${about}`;
  });
  const steps: string[] = [];
  for (const [index, entry] of workflow.definition.steps.entries()) {
    if (isGroup(entry)) {
      steps.push(`${index + 1}. These steps run at the same time:`);
      for (const step of entrySteps(entry)) steps.push(...stepLines(step, serverName, '   '));
    } else {
      steps.push(`${index + 1}. Step:`, ...stepLines(entry, serverName, '   '));
    }
  }
  return [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    `# ${line(workflow.name)}`,
    '',
    summary,
    '',
    '## How to run it',
    '',
    `Call the gateway tool \`mcp_run_workflow\` with \`{"workflow": "${workflow.name}", "inputs": {...}}\`. The`,
    'gateway runs every step as a governed tool call: your policies, approvals, rate limits and argument',
    'checks apply to each step, exactly as to a direct call. The connections authenticate with their own',
    'stored credentials, so a run normally needs no credential. Pass a credential only in an input the',
    'workflow declares for it, never in any other input: run inputs are used for that run and are never',
    'saved with the workflow.',
    '',
    '- `status: "completed"`: `outputs` holds each completed step\'s result.',
    '- `status: "blocked"`: a step needs human approval. Ask a person to approve it at `approvalUrl`, then',
    '  call `mcp_run_workflow` with `{"runId": ..., "approvalId": ...}` to continue from that step.',
    '- `status: "failed"`: the run stopped at `failedStep`. When `outcomeUnknown` is true, that step may',
    '  have changed something: check its effect before running the workflow again.',
    '',
    '## Inputs',
    '',
    ...(inputs.length > 0 ? inputs : ['This workflow takes no inputs.']),
    '',
    '## Steps',
    '',
    ...steps,
    '',
  ].join('\n');
}
