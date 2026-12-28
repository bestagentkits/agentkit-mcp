import type { AppDocumentSpec } from './app-document.js';

/**
 * The view of a Swarm run, over what `swarm_status` and `swarm_result` return: one run, the latest
 * runs or the result of a finished one. It only reads; controlling a run stays with the agent and
 * with the person on the console.
 */

const HELPERS = `
var SWARM_STATES = {
  starting: 'starting', planning: 'getting ready', active: 'working', sleeping: 'waiting for a time or an answer',
  recovering: 'recovering', paused: 'paused', waiting_approval: 'waiting for your approval',
  waiting_budget: 'waiting at its spending limit', completed: 'completed', partial: 'partly done',
  failed: 'failed', cancelled: 'cancelled', expired: 'out of time'
};
var SWARM_TONES = { completed: 'ok', failed: 'error', waiting_approval: 'warn', waiting_budget: 'warn', partial: 'warn',
  expired: 'warn', paused: 'unknown', cancelled: 'unknown' };
function swarmState(state) { return SWARM_STATES[state] || String(state); }
function swarmAmount(value) { return Number.isSafeInteger(value) && value >= 0; }
function swarmUsd(micros) {
  var fraction = String(micros % 1000000).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  return Math.floor(micros / 1000000) + '.' + fraction + ' USD';
}
function swarmShort(value, ui) {
  var text = ui.text(value);
  return text.length > 40 ? text.slice(0, 40) + '...' : text;
}
function swarmSpend(spend) {
  if (!spend) return '';
  var estimated = spend.chargedMicros == null;
  var charge = estimated ? spend.actualMicros : spend.chargedMicros;
  if (!swarmAmount(charge)) return '';
  var limited = swarmAmount(spend.capMicros);
  var label = estimated ? 'Estimated simulated charge' : 'Simulated charge';
  return label + ' ' + swarmUsd(limited ? Math.min(charge, spend.capMicros) : charge)
    + (limited ? ' of ' + swarmUsd(spend.capMicros) : '');
}
`;

const SUMMARY = `
  if (Array.isArray(data.runs)) {
    var open = data.runs.filter(function (r) { return !r.finished; }).length;
    return 'Swarm: ' + ui.plural(data.runs.length, 'run') + (open ? ', ' + open + ' not finished' : '');
  }
  if (!data.runId || !data.state || !Array.isArray(data.assignments)) throw new Error('unknown result');
  var cost = swarmSpend(data.spend);
  var about = data.goal ? ': ' + swarmShort(data.goal, ui) : ' result';
  return 'Swarm ' + swarmState(data.state) + about + (cost ? ' (' + cost + ')' : '');
`;

const RENDER = `
  if (Array.isArray(data.runs)) {
    if (data.runs.length === 0) { ui.root.appendChild(ui.el('p', 'No run yet.', 'muted')); return; }
    ui.root.appendChild(ui.table(['Run', 'Details'], data.runs.map(function (r) {
      var item = ui.el('div', swarmShort(r.goal || 'deleted', ui));
      item.appendChild(ui.el('p', swarmSpend(r.spend), 'muted'));
      item.appendChild(ui.badge(swarmState(r.state), SWARM_TONES[r.state]));
      return [item, ui.button('Open', 'swarm_status', { runId: r.runId })];
    })));
    return;
  }
  ui.root.appendChild(ui.badge(swarmState(data.state), SWARM_TONES[data.state]));
  if (data.goal) ui.root.appendChild(ui.el('p', data.goal));
  if (data.reason) ui.root.appendChild(ui.el('p', data.reason.message, 'error'));
  if (data.stale) ui.root.appendChild(ui.el('p', 'The service did not answer: this is the last known state.', 'muted'));
  if (data.outcome) ui.root.appendChild(ui.el('p', data.outcome.message));
  var spend = data.spend || {};
  var details = [['Run', data.runId]];
  function amount(label, value) { if (swarmAmount(value)) details.push([label, swarmUsd(value)]); }
  amount('Metered', spend.actualMicros);
  var charge = swarmSpend(spend);
  if (charge) details.push(['Budget', charge]);
  amount('Reserved', spend.heldMicros);
  amount('Unconfirmed', spend.unknownMicros);
  amount('Remaining', spend.remainingMicros);
  if (data.deadlineAt != null) details.push(['Time limit', ui.when(data.deadlineAt)]);
  ui.root.appendChild(ui.kv(details));
  if (data.spend) ui.root.appendChild(ui.el('p', 'Costs are simulated. AgentKit charges nothing.', 'muted'));
  if (data.assignments.length > 0) {
    ui.root.appendChild(ui.table(['Task', 'State', 'What came of it'], data.assignments.map(function (a) {
      return [(a.number ? a.number + '. ' : '') + ui.text(a.title), ui.text(a.state),
        ui.text(a.summary || (a.reason && a.reason.message))];
    })));
  }
  var files = (data.files || []).filter(function (f) { return f.state === 'ready'; });
  if (files.length > 0) {
    ui.root.appendChild(ui.el('h2', 'Files'));
    ui.root.appendChild(ui.chips(files.map(function (f) { return f.name; })));
  }
  if (data.goal !== undefined) {
    ui.root.appendChild(data.finished ? ui.button('Result', 'swarm_result', { runId: data.runId })
      : ui.button('Refresh', 'swarm_status', { runId: data.runId }));
  }
`;

export const SWARM_RUN_VIEW: AppDocumentSpec & { tools: readonly string[] } = {
  title: 'Swarm run',
  tools: ['swarm_status', 'swarm_result'],
  appTools: ['swarm_status', 'swarm_result'],
  helpers: HELPERS,
  summary: SUMMARY,
  render: RENDER,
};
