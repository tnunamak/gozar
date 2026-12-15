// What an approval of one setup action covers. Pure: no IO, no provider ids.
//
// Words for a person (a label, help, instructions, a placeholder, a link to a page that explains where to find a value) are never part of
// an approval, so rewording them never asks anyone to approve again. Everything the library or the app acts on stays: the action's id and
// kind, a command that is run, a program it needs, an address or page that is opened or called, a port or listener scope, which secret is
// asked for and what it is used for, the values on offer, who acts and how it is verified, and the disclosure. An action that carries one
// of those only inside a sentence declares it as a field of its own, and the field is what is approved.
import { createHash } from 'node:crypto';

/** Fields that only say something to a person. */
export const WORD_FIELDS = Object.freeze(['label', 'help', 'instructions', 'valueLabel', 'secretLabel', 'valuePlaceholder', 'obtainUrl', 'person']);

const approvedStep = ({ permission, options, ...rest }) => ({ ...rest,
  ...(permission && { permission: { id: permission.id } }),
  ...(Array.isArray(options) && { options: options.map(option => ({ value: option.value })) }) });

/** The approved part of a setup action: the action without its words. A digest recorded in it stays. */
export function approvedAction(action) {
  const out = {};
  for (const [key, value] of Object.entries(action)) {
    if (WORD_FIELDS.includes(key)) continue;
    out[key] = key === 'step' && value && typeof value === 'object' ? approvedStep(value) : value;
  }
  return out;
}

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])]))
    : value;

/** The digest of a setup action's approved part, plus any further values the action's identity depends on (none when null). */
export const actionDigest = (action, ...also) => createHash('sha256').update(JSON.stringify(canonical([approvedAction(action), ...also.filter(value => value !== null && value !== undefined)]))).digest('hex');

// The approved fields a step already shows in a field of its own, or that only name the action: its id, kind and digest, the
// input it fills, its disclosure (the step's words), the page it opens (the step's `link`), the values on offer (the step's
// `options`) and the format of a value (the step's `format`).
const SHOWN_APART = new Set(['id', 'kind', 'digest', 'inputId', 'disclosure', 'href', 'valueFormat', 'step.options']);
const ACTED_ON_LABELS = Object.freeze({
  command: 'Command', requires: 'Needs program', 'connect.host': 'Connects to host', 'connect.port': 'Connects to port',
  'connect.transport': 'Connection transport', 'connect.hostKeyTrust': 'Host key trust', 'connect.identity': 'Connects as',
  'listen.protocol': 'Listens with protocol', 'listen.transport': 'Listens over', 'listen.address': 'Listens on address', 'listen.port': 'Listens on port',
  'uses.permissions': 'Uses permission', 'uses.actions': 'Takes action', 'uses.requests.method': 'Request method', 'uses.requests.url': 'Request address',
  'valueRange.min': 'Lowest value', 'valueRange.max': 'Highest value', required: 'A value is required',
  'artifact.url': 'Downloads', 'artifact.sha256': 'Download checksum (SHA-256)', 'artifact.platform': 'For platform', 'artifact.architecture': 'For architecture',
  'effects.writes': 'Writes', 'effects.networkOrigins': 'Contacts', 'effects.requiresPrivilege': 'Needs administrator rights', 'effects.restartRequired': 'Needs a restart',
  'step.actor': 'Done by', 'step.permission.id': 'Permission', 'step.verification': 'Checked by', 'step.purpose': 'Purpose',
  'step.prerequisites': 'Needs first', 'step.resourceHandle': 'Acts on resource', 'step.browser.expiresAt': 'Sign-in page expires', 'step.browser.pollAfterMs': 'Checks again after (ms)',
});
const labelOf = path => ACTED_ON_LABELS[path] ?? (path.startsWith('subject.') ? `Acts on ${path.slice(8)}` : path.startsWith('record.') ? `Records ${path.slice(7)}` : path);
// One argv as one line a person can read and a shell would run unchanged: an argument with anything but safe characters is quoted.
// Control and Unicode format characters are escaped as UTF-8 bytes in $'...', so the line
// shows every character the command gets and none of them can break or redraw the line.
const CONTROL = /[\u0000-\u001f\u007f\p{Cf}]/u;
const NAMED = { '\n': '\\n', '\t': '\\t', '\r': '\\r' };
const shellArg = arg => {
  const text = String(arg);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  if (!CONTROL.test(text)) return `'${text.replaceAll("'", "'\\''")}'`;
  return `$'${text.replace(/[\\'\u0000-\u001f\u007f\p{Cf}]/gu, c => c === '\\' || c === "'" ? `\\${c}`
    : NAMED[c] ?? [...Buffer.from(c)].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join(''))}'`;
};
export const shellLine = argv => argv.map(shellArg).join(' ');
// A key is one segment of a fact id and path: a dot or percent sign in it is escaped, so no two keys give one id or one path.
const segment = key => key.replaceAll('%', '%25').replaceAll('.', '%2E');

/**
 * What a setup step acts on, as fact rows: every value of the approved part (`approvedAction`, the part the setup digest covers)
 * except those the step shows apart (SHOWN_APART). A command is one row, its argv quoted as a shell would take it; any other list
 * gives one row per entry, and an empty list or group one row that says 'none'. The person approves exactly these values, so
 * nothing the step will act on is left out of the step.
 */
export function actedOnFacts(approved) {
  const rows = [];
  const visit = (value, path, id) => {
    if (SHOWN_APART.has(path) || value === undefined) return;
    if (path === 'command' && Array.isArray(value)) return rows.push(row(id, path, shellLine(value)));
    if (Array.isArray(value)) {
      if (!value.length && path) return rows.push(row(id, path, 'none'));
      return value.forEach((item, index) => visit(item, path, `${id}.${index}`));
    }
    if (value !== null && typeof value === 'object') {
      const keys = Object.keys(value).sort();
      if (!keys.length && path) return rows.push(row(id, path, 'none'));
      for (const key of keys) visit(value[key], path ? `${path}.${segment(key)}` : segment(key), id ? `${id}.${segment(key)}` : segment(key));
      return;
    }
    rows.push(row(id, path, value));
  };
  const row = (id, path, value) => ({ id: `action.${id}`, label: labelOf(path), value, known: true, reason: null,
    group: 'setup-action', affectsConsent: true, source: 'action', asOf: null });
  if (approved && typeof approved === 'object') visit(approved, '', '');
  return rows;
}
