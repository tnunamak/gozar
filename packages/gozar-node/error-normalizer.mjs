// The one place every error becomes what an app sees: a GozarThrownError { code, message, nextAction }.
// A frozen code passes through. A source code the fixture maps (runtime/error-normalization.json, generated
// from test/fixtures/route-contract.json errorNormalization) becomes its frozen target. Anything else is a
// real Gozar fault: internal_error, with the original error kept on `cause` and never on the message.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const table = JSON.parse(readFileSync(new URL('../../runtime/error-normalization.json', import.meta.url), 'utf8'));
const frozen = new Set(table.frozenErrorCodes);
export const errorTargets = Object.freeze({ ...table.map });

/** What JS callers catch: `.code` and `.nextAction`, like the CLI envelope. */
export function gozarError(code, message, nextAction = null, cause = undefined) {
  const error = new Error(message);
  error.code = frozen.has(code) ? code : 'internal_error';
  error.nextAction = nextAction;
  if (cause !== undefined) error.cause = cause;
  return error;
}

/** A step the user carries out themselves; Gozar changes nothing. The digest is over the whole body, so a changed command is a changed action. */
export function instructionAction(id, label, instructions) {
  const body = { id, kind: 'instructions', label, instructions, disclosure: { revision: 'gozar-local-1', text: 'Gozar changes nothing; you run the step yourself.', links: [] } };
  return { ...body, digest: `sha256:${createHash('sha256').update(JSON.stringify(body)).digest('hex')}` };
}

const stateAction = () => ({ id: 'fix-state-permissions', kind: 'instructions', label: 'Fix the state directory permissions',
  digest: 'sha256:gozar-fix-state-permissions', instructions: 'Make the invoking user own the Gozar state directory, with no group or world write.',
  disclosure: { revision: 'gozar-local-1', text: 'Gozar changes nothing; you fix the directory yourself.', links: [] } });

/** The way out when switching accounts does not end it. Every message about another account ends with these words. */
export const OTHER_ACCOUNT_LAST_RESORT = 'If switching does not help, sign in to the account that you want to keep and remove every other account from that service. Add them again only when this message is gone. This computer then counts as a new one there, and addresses that were made with those accounts have ended.';

/** The debt of a removal that waits for the provider's other account. `forward` shows the same words to the person. */
export const OTHER_ACCOUNT_REMOVAL = `The earlier address is not removed yet: its service is signed in to another account on this computer, and the address works again as soon as you switch back. Switch back once; Gozar then finishes the removal. ${OTHER_ACCOUNT_LAST_RESORT}`;

export function normalizeError(error) {
  if (frozen.has(error?.code)) {
    if (error.nextAction === undefined && !Reflect.set(error, 'nextAction', null)) {
      return gozarError(error.code, error.message, null, error);
    }
    return error;
  }
  const target = Object.hasOwn(errorTargets, error?.code) ? errorTargets[error.code] : undefined;
  if (!target) return gozarError('internal_error', 'Unexpected Gozar fault', null, error);
  return gozarError(target, error.message, error.code === 'unsafe_state_path' ? stateAction() : error.nextAction ?? null, error);
}
