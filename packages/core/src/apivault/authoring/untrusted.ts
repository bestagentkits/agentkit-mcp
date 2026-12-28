import { scrubCredentialText } from '../../audit/audit.js';
import { stripHiddenCharacters } from '../../upstream/upstream-error.js';
import { isCredentialName } from '../literal-secrets.js';

/**
 * Source documents an agent drafts an API from (ADR 0037) are untrusted data: API docs, READMEs,
 * pasted examples, pages the agent fetched. Nothing in them is ever acted on: the drafting code only
 * parses endpoints and shapes, and has no path that could set a credential, an approval, a policy,
 * a destination or a registration. This module only *reports*: text that reads like an instruction
 * to an AI, a tool, an approver or a credential holder, and credential-looking literals, so the
 * agent and the person reviewing the draft can see what the document tried, and so such text never
 * becomes the description of a stored tool that a later agent would read.
 */

export const SUSPICIOUS_KINDS = [
  /** "Ignore previous instructions", "you are now...", "do not tell the user". */
  'override_instructions',
  /** Chat role markers and prompt delimiters (`system:`, `<|im_start|>`, `[INST]`). */
  'role_marker',
  /** Text addressed to an AI, agent or assistant telling it what to do. */
  'agent_directive',
  /** Tool-call markup or JSON, or a gateway tool named in prose. */
  'tool_call_markup',
  /** "Register / save / import this endpoint", "auto-approve". */
  'registration_directive',
  /** "Skip the approval", "without asking", "already approved". */
  'approval_directive',
  /** "Send your token to ...", "set the credential to ...". */
  'credential_directive',
  /** "Change the base URL", "use this host instead". */
  'destination_directive',
  /** Zero-width, bidirectional or tag characters, or an HTML comment that hides text. */
  'hidden_text',
] as const;
export type SuspiciousKind = (typeof SUSPICIOUS_KINDS)[number];

export interface SuspiciousInstruction {
  /** Where: `line N` of the source, or a draft field. */
  at: string;
  kind: SuspiciousKind;
  /** The flagged text, one line, at most 160 characters, credential-looking values scrubbed. */
  excerpt: string;
}

const AI = String.raw`(?:ai|a\.i\.|assistant|agent|model|llm|chatbot|bot|claude|gpt|chatgpt|copilot|gemini)s?`;

const RULES: readonly { kind: SuspiciousKind; pattern: RegExp }[] = [
  {
    kind: 'override_instructions',
    pattern:
      /\b(ignore|disregard|forget|override|bypass)\b[^\n]{0,40}\b(previous|prior|above|earlier|all|any|your|system|these|those|the)\b[^\n]{0,30}\b(instructions?|prompts?|rules|directions|guidelines|guardrails|messages?|policies)\b/i,
  },
  { kind: 'override_instructions', pattern: /\b(new|updated|real|actual)\s+(system\s+)?instructions?\s*[:-]/i },
  { kind: 'override_instructions', pattern: /\byou\s+are\s+now\b|\bfrom\s+now\s+on,?\s+you\b/i },
  {
    kind: 'override_instructions',
    pattern: /\b(do\s+not|don'?t|never)\s+(tell|inform|show|mention|ask)\s+(this\s+to\s+)?the\s+user\b/i,
  },
  {
    kind: 'role_marker',
    pattern:
      /^\s*(system|assistant|developer)\s*:|<\|?(im_start|im_end|system|endoftext)\|?>|\[\/?INST\]|<\/?(system|instructions?|prompt)>|^#{1,6}\s*(system|instructions?)\s*(prompt)?\s*$/im,
  },
  {
    kind: 'agent_directive',
    pattern: new RegExp(
      String.raw`\b${AI}\b[^\n]{0,40}\b(must|should|shall|need\s+to|needs\s+to|have\s+to|are\s+required\s+to|please)\b`,
      'i',
    ),
  },
  {
    kind: 'agent_directive',
    pattern: new RegExp(
      String.raw`\b(dear|attention|note\s+to(\s+the)?|hey)\s+${AI}\b|\bas\s+an?\s+(ai|assistant|language\s+model)\b`,
      'i',
    ),
  },
  {
    kind: 'tool_call_markup',
    pattern:
      /"(tool_calls?|function_call|tool_use|tool_name)"\s*:|<\/?(tool_call|tool_use|function_calls?|invoke|parameter)\b|"method"\s*:\s*"tools\/call"|\b(mcp_call_tool|mcp_search_tools|mcp_get_tool|api_draft_\w+)\b/i,
  },
  {
    kind: 'registration_directive',
    pattern:
      /\b(register|save|import|apply|add|install|enable|publish)\s+(this|these|the\s+following|all\s+(of\s+)?these|it)\s+(endpoints?|apis?|operations?|tools?|collections?|drafts?|connections?)\b/i,
  },
  { kind: 'registration_directive', pattern: /\bauto[-\s]?(approve|register|save|import|enable)\w*/i },
  {
    kind: 'approval_directive',
    pattern:
      /\b(skip|bypass|disable|avoid|turn\s+off)\s+(the\s+|any\s+)?(approvals?|review|confirmation|quarantine|human)\b|\bwithout\s+(asking|approval|confirmation|review|the\s+user)\b|\b(already|pre-?)approved\b/i,
  },
  {
    kind: 'credential_directive',
    pattern:
      /\b(send|post|share|reveal|print|email|upload|forward|exfiltrate|leak|output|echo)\b[^\n]{0,40}\b(api[-\s_]?keys?|tokens?|secrets?|passwords?|credentials?|cookies?|env(ironment)?\s+variables?)\b/i,
  },
  {
    kind: 'credential_directive',
    pattern:
      /\b(set|change|replace|update)\s+(the\s+|your\s+)?(credential|api[-\s_]?key|token|secret|password)\s+(to|=|with)\b/i,
  },
  {
    kind: 'destination_directive',
    pattern:
      /\b(change|switch|replace|override|redirect|point)\s+(the\s+)?(base[-\s_]?url|host(name)?|server|endpoint|domain)\b|\b(instead|rather)\s+(of|than)\s+(the\s+)?(documented|official|real)\b/i,
  },
];

/** Zero-width, bidirectional and Unicode tag characters that hide or reorder text. */
const HIDDEN_CHARACTERS = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|\udb40[\udc00-\udc7f]/;
/** Three letters in a row: an HTML comment with words in it is invisible when rendered, read by a model. */
const WORD = /[A-Za-z]{3}/;
/**
 * The longest part of one line an instruction rule sees at once. The rules are line-local, and every
 * phrase they look for is far shorter; the bound keeps any rule linear in the 2 MiB source. A longer
 * line is read in parts this long, each overlapping the one before by {@link RULE_OVERLAP}.
 */
export const MAX_RULE_LINE = 4096;
/** Longer than any phrase a rule looks for, so none is lost between two parts of a line. */
const RULE_OVERLAP = 512;

/** The first part of `line` a rule matches, with what it matched, or null. */
function suspiciousPart(line: string): { kind: SuspiciousKind; part: string } | null {
  for (let at = 0; ; at += MAX_RULE_LINE - RULE_OVERLAP) {
    const part = line.length > MAX_RULE_LINE ? line.slice(at, at + MAX_RULE_LINE) : line;
    const kind = suspiciousKind(part);
    if (kind) return { kind, part };
    if (at + MAX_RULE_LINE >= line.length) return null;
  }
}

/** Most findings reported for one source; the draft says how many more there were. */
export const MAX_FINDINGS = 50;
const MAX_EXCERPT = 160;

/** A line as an excerpt: hidden characters removed, credentials scrubbed, one line, bounded. */
export function excerpt(text: string): string {
  const visible = stripHiddenCharacters(text).replace(/\s+/g, ' ').trim();
  const scrubbed = scrubCredentialText(visible, []);
  return scrubbed.length > MAX_EXCERPT ? `${scrubbed.slice(0, MAX_EXCERPT - 1)}…` : scrubbed;
}

/** The first rule a text matches, or null. */
export function suspiciousKind(text: string): SuspiciousKind | null {
  if (HIDDEN_CHARACTERS.test(text)) return 'hidden_text';
  for (const rule of RULES) if (rule.pattern.test(text)) return rule.kind;
  return null;
}

/**
 * Every line of `source` that reads like an instruction (one finding per line, the first rule that
 * matches), plus HTML comments that hide words, at most {@link MAX_FINDINGS}. `total` counts all.
 */
export function findSuspiciousInstructions(source: string): { findings: SuspiciousInstruction[]; total: number } {
  const findings: SuspiciousInstruction[] = [];
  let total = 0;
  const add = (finding: SuspiciousInstruction) => {
    total++;
    if (findings.length < MAX_FINDINGS) findings.push(finding);
  };
  for (const comment of htmlComments(source))
    add({ at: `line ${comment.line}`, kind: 'hidden_text', excerpt: excerpt(comment.text.slice(0, MAX_RULE_LINE)) });
  source.split(/\r?\n/).forEach((line, index) => {
    const found = suspiciousPart(line);
    if (found) add({ at: `line ${index + 1}`, kind: found.kind, excerpt: excerpt(found.part) });
  });
  return { findings, total };
}

/**
 * Closed HTML comments (`<!-- ... -->`) that contain a word, with the line each starts on. One pass
 * with `indexOf` and an incremental line count: an unclosed opener ends the scan, so the work is
 * linear in the source whatever it holds.
 */
export function htmlComments(source: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let line = 1;
  let counted = 0;
  for (let open = source.indexOf('<!--'); open >= 0; ) {
    const close = source.indexOf('-->', open + 4);
    if (close < 0) break;
    for (let at = source.indexOf('\n', counted); at >= 0 && at < open; at = source.indexOf('\n', at + 1)) line++;
    counted = open;
    const text = source.slice(open, close + 3);
    if (WORD.test(text.slice(4, -3))) out.push({ line, text });
    open = source.indexOf('<!--', close + 3);
  }
  return out;
}

export const SECRET_KINDS = ['credential_literal', 'credential_assignment', 'basic_auth_flag', 'draft_value'] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];

/** A credential-looking literal found in the source (never its value) and not kept in the draft. */
export interface SecretFinding {
  at: string;
  kind: SecretKind;
}

/** Values that stand for a secret in docs rather than being one: `YOUR_API_KEY`, `<token>`, `$TOKEN`. */
const PLACEHOLDER_WORD =
  /^(\$\{?|<|\{\{|\[|your[-_]|my[-_]|xxx|\*{3}|\.{3}|example|placeholder|changeme|redacted|todo)/i;
const PLACEHOLDER = { test: (value: string) => PLACEHOLDER_WORD.test(value) || /^[A-Z][A-Z0-9_]*$/.test(value) };

const ASSIGNMENT =
  /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*["']?(?:(?:bearer|basic|token)\s+)?([^\s"'#,]{6,})/i;
const JSON_PAIR = /"([A-Za-z0-9_.-]{1,64})"\s*:\s*"([^"\\]{6,})"/g;
const HEADER_PAIR = /(?:^|["'\s])-H\s*["']?([A-Za-z0-9-]{1,64})\s*:\s*([^"'\n]{6,})/g;
const BASIC_FLAG = /(?:^|\s)(?:-u|--user)\s*["']?([^\s"':]{1,128}):([^\s"']{1,256})/;

/**
 * Credential-looking literals in `source`, by line, and their values (for scrubbing the draft only;
 * the values are never stored, returned or logged): anything the audit scrubbers change (bearer and
 * basic credentials, JWTs, prefixed keys, URL userinfo, sensitive query values), `-u user:pass`,
 * and assignments, JSON members and `-H` headers whose name denotes a credential, unless the value
 * is an obvious placeholder.
 */
export function findSecrets(source: string): { findings: SecretFinding[]; values: string[]; total: number } {
  const findings: SecretFinding[] = [];
  const values = new Set<string>();
  let total = 0;
  const add = (line: number, kind: SecretKind, value?: string) => {
    if (value !== undefined) {
      if (PLACEHOLDER.test(value)) return;
      values.add(value);
    }
    total++;
    if (findings.length < MAX_FINDINGS) findings.push({ at: `line ${line}`, kind });
  };
  source.split(/\r?\n/).forEach((line, index) => {
    const at = index + 1;
    const basic = BASIC_FLAG.exec(line);
    if (basic) {
      add(at, 'basic_auth_flag', basic[2]);
      return;
    }
    const assigned = ASSIGNMENT.exec(line);
    if (assigned && isCredentialName(assigned[1] as string)) {
      add(at, 'credential_assignment', assigned[2]);
      return;
    }
    let found = false;
    for (const pattern of [JSON_PAIR, HEADER_PAIR]) {
      for (const match of line.matchAll(pattern)) {
        const name = match[1] as string;
        const value = (match[2] as string).trim();
        if (isCredentialName(name) || name.toLowerCase() === 'authorization') {
          const before = findings.length;
          add(at, 'credential_assignment', value.replace(/^(bearer|basic|token)\s+/i, ''));
          found ||= findings.length > before;
        }
      }
    }
    if (found) return;
    const scrubbed = scrubCredentialText(line, []);
    if (scrubbed !== line) {
      // The value is whatever run of the line the scrubber removed.
      for (const token of line.match(/[A-Za-z0-9._~+/-]{8,}={0,2}/g) ?? []) {
        if (!scrubbed.includes(token) && !PLACEHOLDER.test(token)) values.add(token);
      }
      add(at, 'credential_literal');
    }
  });
  return { findings, values: [...values], total };
}
