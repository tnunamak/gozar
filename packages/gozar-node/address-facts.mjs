// Two facts about a way that an app shows a person and never derives itself: whether its address carries a port number,
// with the note Gozar writes for that, and whether the account the way needs is free. Pure: no IO, no provider ids.

/** What a person reads beside an address that carries a port number. Gozar writes it; an app shows it as written. */
export const PORT_NOTE = 'Some assistants do not accept an address with a port number.';

/**
 * Whether an address carries a port number. For a known origin, from the origin itself: URL parsing drops a scheme's default port
 * (`https://host:443`), and any port that stays (`tcp://host:443`, `http://host:443`) is one a person has to enter. Before a route has an
 * origin, from the ports it may use: none of them 443 is true, only 443 is false, and a mix is null because the choice is made when
 * the route starts. A provider that assigns the whole address declares the answer in its definition (`address.portInAddress`), or
 * leaves it null.
 */
export function portInAddress(origin, address) {
  if (typeof origin === 'string') {
    try { return new URL(origin).port !== ''; } catch { /* not a URL: judge by the declaration */ }
  }
  const ports = address?.ports;
  if (Array.isArray(ports) && ports.length) return ports.every(port => port !== 443) ? true : ports.every(port => port === 443) ? false : null;
  return typeof address?.portInAddress === 'boolean' ? address.portInAddress : null;
}

/** The address facts for one origin (or none yet): the port answer, and the note whenever the address has or may have a port. */
export const addressFacts = (address, origin = null) => {
  const port = portInAddress(origin, address);
  return { ...address, portInAddress: port, portNote: port === false ? null : PORT_NOTE };
};

/** Whether the account a way needs costs nothing: null when it needs none, or when its cost is not settled. */
export const accountFreeOf = properties => properties?.needsAccount !== true ? null
  : properties.cost?.kind === 'free' ? true : properties.cost?.kind === 'paid' ? false : null;
