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
