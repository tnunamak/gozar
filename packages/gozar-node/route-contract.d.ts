// Gozar consumer contract: query version 1, catalog and route response version 2.
//
// Types only: this file declares the consumer boundary and implements nothing. The JSON Schemas in
// runtime/route-catalog.schema.json and the fixtures in test/fixtures/route-contract.json are the
// machine-checkable form of the same shapes; a change to one needs a versioned change to all three.
// Provider names, provider enums and adapter tuples never appear here: apps branch on these shapes
// and on GozarErrorCode only.

// --- Shapes -------------------------------------------------------------------------------------

export type Reach = 'internet' | 'tailnet' | 'lan' | 'this-device' | 'unknown';

export type Usage =
  | { kind: 'durable'; routeId: string }
  | { kind: 'session'; lifetimeMs: number }
  | { kind: 'attached' };

export type Requirements = {
  /** A requirement can never ask for 'unknown' reach; only Properties.reach may be unknown. */
  reach: Exclude<Reach, 'unknown'>;
  /**
   * 'https' (the default use) needs an encrypted route. 'any' also accepts plain HTTP and is valid only with reach
   * 'lan' or 'this-device'; with any other reach the query fails with invalid_input.
   */
  transport: 'https' | 'tcp' | 'tls' | 'any';
  payloadAccess: 'endpoint-only' | 'allow-provider';
  address: 'stable' | 'any';
  /** 'none' means ready now; 'allow' permits a candidate that still needs a setup action. */
  setup: 'none' | 'allow';
  protocols: ('sse' | 'streamable-http' | 'oauth-dcr')[];
};

export type Query = {
  /** A new reconsent request without an operationId does not inherit the earlier operation receipt. */
  operationId?:string;
  hostCapabilities?:import('./embedding-contract.js').HostCapabilities;
  /**
   * Explicit refresh request (0.5.2) on `listProviders`, `beginConfigurationDraft` and
   * `readConfigurationDraft`: this read owns the provider probes and awaits them (concurrent refreshes of one
   * scope share one probe). Without it a poll NEVER probes: a fresh hit serves the retained projection, an
   * expired hit serves it with its actual `checkedAt` and `fresh: false`, and a cold read answers declared
   * unknown (`checkedAt: null`). The route catalog and every consent, plan, redeem and effect check observe live.
   */
  refresh?:boolean;
  schemaVersion: 1;
  owner: string;
  target: string;
  usage: Usage;
  requirements: Requirements;
  home: string;
  /** Gozar-owned named policy; uninterpreted by apps. Unknown name: route_not_found. */
  route?: string;
  origin?: string;
  /**
   * Selects exactly one adapter by the `providerId` its Candidate shows; the catalog then holds only that candidate.
   * An unknown id is route_not_found, and its message lists every id on offer. Not valid together with `route`.
   * Apps show, store and send the id back; they never compare it with a literal.
   */
  providerId?: string;
  /** Default: 'create'. */
  intent?: 'create' | 'adopt';
  /** Opaque reference from inspectLegacyRoute. */
  migrationRef?: string;
};

export type Disclosure = {
  revision: string;
  text: string;
  links: { rel: 'terms' | 'privacy'; label: string; href: string }[];
};

export type {SetupStep,SetupEvidence,SetupResource,SetupOperationRef,RunSetupOperationRequest,SetupOperation,InteractiveSetupOperation,SafeSetupAction} from './provider-setup-contract.js';
import type {SetupStep,SetupOperationRef,RunSetupOperationRequest,SetupOperation,InteractiveSetupOperation,SafeSetupAction} from './provider-setup-contract.js';

export type Action = {
  id: string;
  kind: 'open-url' | 'instructions' | 'provide-secret' | 'provide-value' | 'gozar-runs'|'clear-input'|'install-artifact';
  inputId?:string;
  step?:SetupStep;
  consent?:SetupConsentSnapshot;
  review?:{canonicalInput:unknown};
  label: string;
  digest: string;
  disclosure: Disclosure;
  href?: string;
  instructions?: string;
  secretLabel?: string;
  obtainUrl?: string;
  person?: SetupPersonCopy;
  help?: string;
  /**
   * What the action acts on, declared as fields so an approval covers them and not the sentence that mentions them: the command to run
   * (argv), the programs it needs, the connection it allows, the listener scope it approves, what a secret is used for, the thing it
   * creates or removes, and the range a value must fall in. Words (`label`, `help`, `instructions`, placeholders, `obtainUrl`, `person`)
   * are not part of an approval.
   */
  command?: string[];
  requires?: string[];
  connect?: { host: string; port: number; transport: string; hostKeyTrust: string; identity: string };
  listen?: { protocol: string; transport: string; address: string | null; port: number | null };
  uses?: { permissions?: string[]; actions?: string[]; requests?: { method: string; url: string }[] };
  subject?: Record<string, unknown>;
  record?: Record<string, unknown>;
  valueRange?: { min: number; max: number };
  /** For 'provide-value' only: a plain, non-secret input (a domain, an address). Answer it with runSetupAction `value`. */
  valueLabel?: string;
  valuePlaceholder?: string;
  valueFormat?: 'https-origin' | 'domain' | 'text';
  required?: boolean;
  artifact?:{url:string;sha256:string;platform:string;architecture:string};
  effects?:{writes:string[];networkOrigins:string[];requiresPrivilege:boolean;restartRequired:boolean};
};

export type Cost =
  | { kind: 'free'; summary: string }
  | { kind: 'unknown'; summary: string }
  | { kind: 'paid'; summary: string; amount: number; currency: string; period: string };

export type Properties = {
  reach: Reach;
  transport: 'http' | 'https' | 'tcp' | 'tls';
  traffic: {
    tlsTermination: 'endpoint' | 'provider' | 'unknown';
    providerCanReadPayload: boolean | null;
    readers: string[];
    metadataVisibleTo: string[];
    evidenceRef: string | null;
  };
  address: {
    stability: 'stable' | 'ephemeral' | 'unknown'; scope: string; conditions: string[];
    /** The public ports a route of the queried (or viewed) usage kind may use, in the order Gozar tries them; null when the provider assigns the port. */
    ports: number[] | null;
    /**
     * Whether the address carries a port number other than 443: for a route view, of the address it has; before that, of the address it
     * would give. null when that is decided as the route starts or is not known.
     */
    portInAddress: boolean | null;
    /** What a person reads beside an address that has or may have a port number, as Gozar wrote it; null when it has none. */
    portNote: string | null;
  };
  cost: Cost;
  needsAccount: boolean | null;
  /** Whether the account this way needs costs nothing; null when it needs none or its cost is not settled. */
  accountFree: boolean | null;
  lifetimes: ('session' | 'attached' | 'durable')[];
  supervision: 'controller' | 'provider-persistent' | 'host-supervised';
  protocols: { sse: boolean; streamableHttp: boolean; oauthDcr: boolean };
  /**
   * What Gozar checks before it publishes: where the check runs from, and which checks it makes for this request.
   * `tls` appears only for an https provider, and `sse` only when the request asks for SSE.
   */
  proof: { vantage: ProofVantage; checks: ProofCheck[] };
};

export type ProofVantage = 'public' | 'tailnet' | 'lan' | 'this-device' | 'none';
export type ProofCheck = 'tls' | 'nonce' | 'sse';

export type UnmetRequirement = 'reach' | 'transport' | 'payloadAccess' | 'address' | 'setup' | 'protocols' | 'usage' | 'platform';
export type UnmetReason = 'not_met' | 'unknown' | 'unsupported_platform';


/** An observation, never a guessed default. */
export type Observation<T> = { known: true; value: T } | { known: false; reason: string };
/** Open display data. Show every affectsConsent row before approval. Groups and ids are open strings. */
export type Fact = { id: string; label: string; value: string | number | boolean | null; group: string;
  affectsConsent: boolean; source: string; asOf: string | null } &
  ({ known: true; reason?: string|null } | { known: false; reason: string });
export type SetupConsentScope={kind:'setup';registryId:string;operationalScope:string;scopeId:string;providerId:string;configurationRevision:string;draftId:string|null;actionId:string;disclosureRevision:string;actionDigest:string;operation?:{id:string;revision:number}};
export type RouteConsentScope={kind:'route';registryId:string;operationalScope:string;scopeId:string;providerId:string;configurationRevision:string;query:{usage:Usage;reach:Reach;transport:Properties['transport'];target:string;expectedOrigin:string|null};reviewHandle?:string;handleGeneration?:number};
/** The actual typed canonical input. Setup includes the full trusted action, including artifact/effect disclosures. */
/** The part of a setup action an approval covers: the action without its words (`label`, `help`, `instructions`, placeholders, `obtainUrl`, `person`, a permission's and an option's label). */
export type ApprovedSetupAction=Omit<SafeSetupAction,'label'|'help'|'instructions'|'valueLabel'|'secretLabel'|'valuePlaceholder'|'obtainUrl'|'person'|'step'>&{
  step?:Omit<SetupStep,'permission'|'options'>&{permission:{id:string};options?:{value:string}[]}};
export type SetupConsentDisclosures={action:ApprovedSetupAction};
export type RouteConsentDisclosures={ownership:RouteView['ownership'];reach:Reach;transport:Properties['transport'];traffic:Properties['traffic'];address:Properties['address'];cost:Cost;lifetimes:Properties['lifetimes'];supervision:Properties['supervision'];protocols:Properties['protocols'];disclosure:Disclosure};
export type ConsentDisclosures=SetupConsentDisclosures|RouteConsentDisclosures;
export type SetupConsentSnapshot={scope:SetupConsentScope;consentFactsDigest:string;facts:Fact[];disclosures:SetupConsentDisclosures};
export type RouteConsentSnapshot={scope:RouteConsentScope;consentFactsDigest:string;facts:Fact[];disclosures:RouteConsentDisclosures};
export type ConsentSnapshot=SetupConsentSnapshot|RouteConsentSnapshot;
export type Availability = Record<Usage['kind'], { state: 'available' | 'detect-only' | 'unsupported'; reason: string }>;
export type Prerequisite = { id: string; label: string; state: 'present' | 'missing' | 'unknown' | 'denied'|'unsupported';
  observation?:Observation<boolean|string>;observedAt: string|null; version: Observation<string>; remedy: Action | null };
export type SetupPersonCopy = { title: string; obtainHelp: string | null; fieldLabel: string | null };
export type InputRequirement = { id: string; actionId:string; label: string; kind: 'text' | 'domain' | 'https-origin'; secret: boolean; help: string;
  required: boolean; obtainUrl: string | null; person?: SetupPersonCopy; validation: 'syntax-only' };
export type Configuration = { revision:string;scopeId:string;inputRequirements: InputRequirement[]; values: Record<string,string>;
  credentials: Record<string,Observation<boolean>>; actions: Action[] };

export type Candidate = {
  consent:RouteConsentSnapshot;
  consentFactsDigest:string;
  review:{canonicalInput:unknown};
  availability: Availability;
  /** Whether this release offers the way to a person who did not choose it (see `offered` in `listProviders`). */
  offered?: boolean;
  prerequisites: Prerequisite[];
  facts: Fact[];
  configuration: Configuration;
  /** The adapter's own stable id, the value `Query.providerId` takes. Pass-through data: show it, store it, send it back. */
  providerId: string;
  /** Opaque to apps. */
  name: string;
  /** Opaque to apps; the only value usable in a preference list. */
  preferenceRef: string;
  rank: number;
  eligible: boolean;
  unmet: { requirement: UnmetRequirement; actual: unknown; reasonCode: UnmetReason }[];
  display: {
    label: string; description: string;
    /** One static sentence: what a route of the queried usage kind needs on this computer, naming its ports. Shown whether or not setup is ready. */
    needs: string;
    /**
     * The way in a person's words, or null when its definition gives none. `title` names it. `sentenceName` is its name inside a
     * sentence. `address` says what you get, `cost` what it costs and whether it needs an account, `needs` what must already be on
     * this computer, and `readers` who can read what passes through. `confirm` is what the first turn-on asks; its `body` starts
     * with `{app}`, where the app's name goes. Gozar always sets it; a catalog from elsewhere may leave it out.
     */
    person?: { title: string; sentenceName: string; address: string; cost: string; needs: string; readers: string;
      confirm: { title: string; body: string } } | null;
  };
  /** The route owner from the validated adapter definition. Unspecified ownership defaults to Gozar. */
  ownership: RouteView['ownership'];
  properties: Properties;
  /**
   * On a platform Gozar does not support (anything but Linux and macOS in 0.2.0), every candidate has
   * setup.state 'unsupported', eligible false and the unmet entry
   * `{requirement:'platform', reasonCode:'unsupported_platform'}` (revision 3; amendment 3).
   */
  setup: { state: 'ready' | 'action-required' | 'unsupported' | 'unknown' | 'detect-only'; actions: Action[] };
  disclosure: Disclosure;
  /**
   * Set only when `eligible` is true AND `setup.state` is 'ready'. An 'action-required' candidate has
   * null: after runSetupAction the app asks the catalog again to get a token. Bearer data: hold
   * transiently or in a 0600 file; never log.
   */
  candidateToken: string | null;
  expiresAt: string | null;
};

export type Catalog = {
  schemaVersion: 2;
  features: string[];
  catalogRevision: string;
  observedAt: string;
  preferenceRevision: number;
  candidates: Candidate[];
  noMatch: null | { code: 'requirements_unsatisfied'; requirements: string[] };
};

export type Handle = { kind: 'session' | 'attached' | 'durable' | 'external'; id: string; generation: number };

export type Ingress = {
  generation: number;
  verifiedAt: string;
  validUntil: string;
  publicAuthority: string;
  authorityHandling: 'configured-origin';
  clientAddress:
    | { source: 'unavailable'; reason: string }
    | { source: 'socket' }
    | {
        source: 'trusted-header';
        evidenceRef: string;
        peer:
          | { kind: 'unix-socket'; path: string; ownerUid: number }
          | { kind: 'mtls'; spkiSha256: string }
          | { kind: 'network-boundary'; cidrs: string[]; boundaryRef: string };
        header: {
          name: string;
          format: 'rfc7239' | 'ip-list';
          sanitization: 'strip-inbound-and-write';
          selection: 'rightmost-untrusted';
          trustedHops: number;
          trustedProxyCidrs: string[];
        };
      };
};

export interface ProofFailure {
  /** `check` is a proof that was set aside or did not reach the network. */
  step: 'name-server' | 'connect' | 'tls' | 'request' | 'answer' | 'check';
  /** Which request of the proof was out; `null` before the first and for a step that is no request. */
  request: 'identity' | 'stream' | 'application' | null;
  /** A system error code or Gozar's own word for it, such as `ECONNREFUSED`, `TIMEOUT`, `HTTP_502`, `DNS_NO_ADDRESS` or `HOST_UNREACHABLE` (the name server answered, but nothing leads to the host). Not a `GozarErrorCode`. */
  reason: string;
  elapsedMs: number;
  /** The time limit that ended it: one request's, the probe's, or the whole proof's. */
  limit: { name: 'request' | 'probe' | 'proof'; ms: number } | null;
}
export type RouteView = {
  /** Present when recorded evidence says the address was ended outside Gozar. A fresh approval clears it. A removed session keeps it. */
  reason?:'ended-outside';
  consentFactsDigest?:string|null;
  consentChange?:{oldDigest:string;newDigest:string;nextAction:Action|null;reason:string};
  operationId:string|null;
  binding:import('./embedding-contract.js').RouteBinding;
  schemaVersion: 2;
  routeState: 'detected' | 'verified' | 'expired' | 'cleanup-unconfirmed' | 'inactive' | 'unknown';
  expiresAt: Observation<string>;
  hostConfiguration: { target: Observation<string>; localPort: Observation<number>; bindTarget: Observation<string>; origin: Observation<string> };
  facts: Fact[];
  actions: ('stop' | 'edit' | 'rotate')[];
  handle: Handle;
  origin: string | null;
  published: string | null;
  state: 'creating' | 'usable' | 'unverified' | 'unknown' | 'lost' | 'suspending' | 'suspended' | 'address_changed' | 'uncertain' | 'releasing' | 'released' | 'handing-back';
  ownership: 'gozar-owned' | 'external-owned';
  properties: Properties;
  ingress: Ingress | null;
  /** `vantage` is where the last check actually ran from; a check made from this computer is 'this-device'. `checks` lists what that check made. */
  verification: { status: 'verified' | 'unverified'; observedAt:string|null;subject:ProofSubject|null;checkedAt: string | null; vantage: ProofVantage; checks: ProofCheck[]; validUntil: Observation<string>; results: {check: ProofCheck; status: 'passed' | 'failed' | 'unknown'}[];
    /**
     * Why the last proof of a session or attached route did not pass; for people and logs. Beside status 'verified' the address is in
     * doubt: a re-check got no usable answer, the address stays published on its last proof, and Gozar is looking again. It is
     * withdrawn about 22 s after the first such failure at the latest (`validUntil` ends just after that), or at once when something
     * other than this app answers. A 429, 502, 503 or 504 counts as no usable answer, and so do settings that cannot be read on this
     * computer just now (`SETTINGS_UNREADABLE`).
     * A lasting address carries it too. Each look remains a fresh strict check; only status may retain this process's
     * exact unexpired earlier proof after an unanswered check. It is never saved, renewed or used to publish,
     * and does not survive a stop, changed consent, wrong answer or expired proof.
     * Beside state `unknown` it says why the provider could not be read, such as `PROVIDER_UNAVAILABLE` or `PROVIDER_DENIED`.
     * `PROVIDER_OTHER_ACCOUNT`: the provider is signed in to another account. The address comes back by itself with its own account.
     */
    failure?: ProofFailure };
  limits: { recommendedPollIntervalMs: number; idleTimeoutMs: number | null };
  cleanup: { state: 'none' | 'unconfirmed' | 'confirmed'; message?: string;nextAction:Action|null };
};
export type ProofSubject={origin:string;target:string;instanceId:string;handleGeneration:number;bootId:string};

export type Approval = { kind:'route';consentFactsDigest:string;candidateToken: string; disclosureRevision: string };

/** Frozen. Apps branch only on these codes; provider diagnostics stay inside Gozar. */
export type GozarErrorCode =
  | 'invalid_input' | 'requirements_unsatisfied' | 'setup_required' | 'consent_required' | 'consent_unknown'
  | 'consent_expired' | 'consent_mismatch' | 'candidate_stale' | 'preference_conflict' | 'route_not_found'
  | 'route_conflict' | 'address_changed' | 'stopped_by_user' | 'handing_back' | 'verification_failed'
  | 'provider_unavailable' | 'cleanup_debt' | 'unsupported' | 'ambiguous_route' | 'busy' | 'internal_error'
  | 'configuration_stale'|'configuration_in_use'|'secret_in_use'|'secret_backend_locked'|'secret_backend_unavailable'
  | 'host_policy_denied'|'artifact_integrity_failed'|'configuration_migration_required'|'proof_refresh_unsupported'|'operation_conflict'|'step_changed';
// 'busy': a lock is held, or the helper process of an earlier session on the same port is still ending; retry after a pause. 'internal_error': an unexpected Gozar fault.

export type GozarError = { schemaVersion: 1; error: { code: GozarErrorCode; message: string; nextAction: Action | null } };

/** What JS callers catch: `.code` and `.nextAction` carry the same data as the CLI GozarError envelope. */
export interface GozarThrownError extends Error { code: GozarErrorCode; nextAction: Action | null;route?:RouteView;
  /** With `stopped_by_user`: 'ended-outside' when somebody ended or changed the address outside Gozar; absent for a stop by the user.
   * With `provider_unavailable`: 'other-account' when the provider is signed in to another account than the one the address was made with.
   * 'network' when the call failed because this computer has no network path: it says nothing about the route. */
  reason?:import('./embedding-contract.js').ConfigurationMigrationReason|'ended-outside'|'other-account'|'network';migration?:import('./embedding-contract.js').ConfigurationMigration }

// --- Results and records ------------------------------------------------------------------------

export type PreferenceRecord = {
  schemaVersion: 1;
  scope: 'user';
  revision: number;
  /** What was stored: preferenceRef or providerId values. */
  adapterPreference: string[];
  onUnavailable: 'ask';
};

export type SetupActionResult = {
  configuration:Configuration;configurationRevision:string;scopeId:string;
  schemaVersion: 1;
  state: 'complete' | 'pending' | 'blocked';
  nextAction: Action | null;
  catalogRevision: string;
};

export type WatchEvent = {
  schemaVersion: 1;
  sequence: number;
  type: 'snapshot' | 'changed' | 'terminal'|'consent_changed';
  oldDigest?:string;newDigest?:string;nextAction?:Action|null;reason?:string;
  route: RouteView;
};

export type InspectLegacyRouteResult = {
  schemaVersion: 1;
  migrationRef: string;
  origin: string | null;
  target: string;
  bridgeHome: string | null;
  state: 'adoptable' | 'external' | 'blocked';
  reasonCode: 'unrecognized_format' | 'not_found' | 'target_mismatch' | 'origin_mismatch' | 'not_adoptable' | null;
  /** For 'unrecognized_format': the sign-in-again setup action. */
  nextAction: Action | null;
};

export type ResolveClientAddressResult = {
  address: string | null;
  source: 'socket' | 'trusted-header' | 'unavailable';
  reason: string | null;
};

// --- Requests -----------------------------------------------------------------------------------

/** Paths are opaque input. Gozar recognises provider-owned formats only; anything else becomes a sign-in-again setup action. */
export type InspectLegacyRouteRequest = {
  home: string;
  owner: string;
  source: { stateFiles: string[] };
  origin?: string;
  target: string;
};

/**
 * Requires usage.kind 'durable'. After `stopped_by_user`, by a stop of the user or because somebody closed the public address
 * outside Gozar (`reason: 'ended-outside'`), it needs `reconsent: true` with a fresh `approval` for the same address;
 * `reconsent: true` without `approval` fails with consent_required (revision 3).
 */
export type EnsureRouteRequest = Query & { intent?: 'create'; usage: { kind: 'durable'; routeId: string }; approval?: Approval; reconsent?: boolean };

/**
 * Durable only; no claim input. The old-owner fence is the caller's precondition. `approval` is always
 * required. A user-stop tombstone is cleared only when `reconsent: true` is also set; without it,
 * adopt fails with stopped_by_user (symmetric with ensureRoute).
 */
export type AdoptRouteRequest = Query & {
  intent?: 'adopt';
  usage: { kind: 'durable'; routeId: string };
  reconsent?: boolean;
  origin: string;
  approval: Approval;
  handover: { from: string; generation: number };
};

/**
 * Session or attached usage only. With attached usage the calling process holds the lease: the library
 * sends heartbeats on an unref'd timer, process exit ends the lease within the expiry window, and
 * closeRoute({handle}) ends it early. There is no lease object and no extra export.
 */
export type ExposeRequest = Query & {
  intent?: 'create';
  usage: { kind: 'session'; lifetimeMs: number } | { kind: 'attached' };
  approval: Approval;
  /**
   * A session ends with its owner too: the calling process holds the same lease an attached route has
   * (5 s beat; the route is removed after 20 s of owner absence, counted while the machine is awake).
   * Default false: a session runs for its lifetime alone. An attached route always holds the lease.
   * An address its owner runs (an `external-owned` provider) cannot end with the app: `true` is refused with
   * `invalid_input` before the approval is used.
   */
  ownerLease?: boolean;
  /**
   * Matching operation replay never reallocates. Verified waits for live readiness;
   * retained failure/creator-loss evidence and confirmed Stop remain recovery reads.
   * Internal replay delays and status IO share a deadline; expiry is provider_unavailable
   * with the exact retained route. Journal locks have an independent acquisition bound.
   */
  wait: 'allocated' | 'verified';
  /**
   * Opt this route into a mark. `mark` is 32 random bytes as base64url, minted and held by the app. The gate writes it as the
   * `gozar-route` header on every request it proxies for this route, after removing any `gozar-route` header the caller sent.
   * It is held in the controller's private bootstrap and never appears in a RouteView, snapshot, error, log or other saved file.
   * Only an attached or session route through Gozar's gate carries a mark; an owner-run address refuses it before approval is spent.
   */
  ingress?: { mark: string };
};

export type RouteRef = { home: string; handle: Handle };
export type SuspendRouteRequest = RouteRef & { handle: Handle & { kind: 'durable' } };
export type CloseRouteRequest = RouteRef & {
  mode: 'remove';
  /**
   * Durable routes only, for an app that saves its user's approval itself. When somebody ended the address outside Gozar, the call
   * closes it, keeps the route and is refused with `stopped_by_user` and `reason: 'ended-outside'`. End your saved approval, then call
   * again without this option. Without it the route is removed and nothing tells you who ended the address.
   */
  keepIfEnded?: boolean;
};
export type WatchRoutesRequest = RouteRef & { signal: AbortSignal; intervalMs?: number };
export type SetRoutePreferencesRequest = {
  profileHome: string;
  expectedRevision: number;
  /** preferenceRef or providerId values. */
  adapterPreference: string[];
  onUnavailable: 'ask';
};
export type RunSetupActionRequest = {
  operationId?:never;
  home: string;
  owner?:string;providerId:string;expectedConfigurationRevision:string;draftId?:string;
  actionId: string;
  approval: { kind:'setup';consentFactsDigest:string;digest: string; disclosureRevision: string };
  /** Points into Gozar's private store; never a token value. For 'provide-secret'. */
  secretHandle?: string;
  /** For 'provide-value': checked against the action's valueFormat, then kept as configuration (not in the secret store). */
  value?: string;
};

/** Transport-derived facts only. The exact member types are not fixed by the plan; see Open contract questions. */
export type ClientAddressProof = {
  socketPeer: { address: string; port: number };
  peerIdentity:
    | { kind: 'unix-socket'; path: string; ownerUid: number }
    | { kind: 'mtls'; spkiSha256: string }
    | { kind: 'network-boundary'; address: string }
    | null;
  headers: Record<string, string | string[]>;
  now: number;
  routeGeneration: number;
};

// --- Root exports -------------------------------------------------------------------------------

export function catalogRoutes(query: Query): Promise<Catalog>;
/** Alias of catalogRoutes. */
export function detect(query: Query): Promise<Catalog>;
export function inspectLegacyRoute(request: InspectLegacyRouteRequest): Promise<InspectLegacyRouteResult>;
export function ensureRoute(request: EnsureRouteRequest): Promise<RouteView>;
export function adoptRoute(request: AdoptRouteRequest): Promise<RouteView>;
/**
 * Fresh proof for one handle. An external service is read with `handle: {kind:'external', id:<origin>}`
 * and returns the normalized RouteView (ownership 'external-owned'); there is no separate projection export.
 */
export function routeStatus(request: RouteRef): Promise<RouteView>;
/** Removes forwarding but keeps the pin and consent. Resume with ensureRoute. */
export function suspendRoute(request: SuspendRouteRequest): Promise<RouteView>;
export function closeRoute(request: CloseRouteRequest): Promise<RouteView>;
export function watchRoutes(request: WatchRoutesRequest): AsyncIterable<WatchEvent>;
export function getRoutePreferences(request: { profileHome: string }): Promise<PreferenceRecord>;
export function setRoutePreferences(request: SetRoutePreferencesRequest): Promise<PreferenceRecord>;
export function runSetupAction(request: RunSetupOperationRequest): Promise<SetupOperation>;
export function runSetupAction(request: RunSetupActionRequest): Promise<SetupActionResult>;
/** Ask for the ephemeral handoff only when opening it in an authorized interactive host. */
export function readSetupOperation<Interactive extends boolean | undefined = undefined>(
  request: SetupOperationRef & { includeBrowserHandoff?: Interactive } &
    (true extends Interactive ? (Interactive extends true ? { includeBrowserHandoff: true } : unknown) : unknown),
): Promise<Interactive extends true ? InteractiveSetupOperation : SetupOperation>;
export function cancelSetupOperation(request: SetupOperationRef): Promise<SetupOperation>;
export function resolveClientAddress(proof: ClientAddressProof, ingress: Ingress): ResolveClientAddressResult;

/**
 * Which gozar route, if any, carried a request. `route`: it carries the mark of a route Gozar has not confirmed removed.
 * `not-a-route`: it does not, Gozar has read the saved routes of every home this process uses, no start is in progress, and every
 * route it knows writes a mark. `unknown`: anything else, including before the first read of a home's saved routes.
 * Provenance only: it does not say who the caller is, and `not-a-route` does not mean the request came from this computer.
 */
export type RequestIngress = { through: 'route'; routeKey: string } | { through: 'unknown' } | { through: 'not-a-route' };
export function ingress(request: { headers?: Record<string, string | string[] | undefined>; rawHeaders?: string[] }): RequestIngress;
/** The request a gated route delivers to the app, as data: what the gate keeps, strips and writes. The mark's value is never in it. */
export const proxiedRequest: {
  readonly schemaVersion: 1;
  /** The Host header the provider sent; the gate does not rewrite it. */
  readonly host: 'as-sent-by-provider';
  readonly stripped: readonly string[];
  readonly written: readonly { readonly name: string; readonly value: 'gate-peer-address' }[];
  /** Added for a route that was opened with `ingress: { mark }`. */
  readonly whenMarked: { readonly stripped: readonly string[]; readonly written: readonly { readonly name: string; readonly value: 'route-mark' }[] };
};

/** Attached and session usage return a plain RouteView; see ExposeRequest for who holds the lease. */
export function expose(request: ExposeRequest): Promise<RouteView>;
/** A session recorded under one port in a Gozar home. `earlierVersion` entries are history of a session an older version started. */
export type RecordedSession = {
  port: number; state: string; origin: string | null; cleanup: string;
  handle?: Handle; earlierVersion?: true; targetCheck?: unknown; error?: string;
};
export type SessionPortRef = { home?: string; port?: number };
/** Reads the sessions recorded in a home; changes nothing. */
export function status(options?: SessionPortRef): Promise<{ schemaVersion: 1; sessions: RecordedSession[] }>;
/** Closes the one session recorded for `port`. `cleanup.state` says whether removal is confirmed. */
export function stop(options: SessionPortRef & { port: number }): Promise<{ schemaVersion: 1; session: Record<string, unknown> }>;

// --- Kept service and hand-back exports (also at @tnunamak/gozar/service) ------------------------
// The pre-0.2 durable signatures (ensureRoute/adoptRoute with adapterId and approvals tuples, and
// statusRoutes) are not kept. The root
// ensureRoute/adoptRoute above replace them.

export type ServiceRoute = Record<string, unknown>;
export function addService(request: { origin: string; target: string; home?: string; verifyCmd?: string | null }): Promise<{ schemaVersion: 1; route: ServiceRoute }>;
export function statusServices(request?: { home?: string; origin?: string }): Promise<{ schemaVersion: 1; routes: ServiceRoute[] }>;
export function removeService(request: { origin: string; home?: string }): Promise<{ schemaVersion: 1; origin: string; removed: boolean }>;
/** In-app proof handler; returns true when it answered the request. */
export function createServiceVerifier(): (req: unknown, res: unknown) => boolean;

export type ReleaseRouteResult = { schemaVersion: 1; routeId: string; removed: boolean; providerRemoved: boolean; cleanupDebt: unknown };
/** `claim` is opaque Gozar-owned rollback data, never an adopt input. */
export type HandBackResult = { schemaVersion: 1; routeId: string; claim: unknown; transfer: string };
export function releaseRoute(request: { routeId: string; mode: 'hand-back'; home?: string }): Promise<HandBackResult>;
/**
 * `mode: 'dismiss'` forgets a released route whose rule Gozar can't remove, and leaves the rule in place. For a public address,
 * and when its provider is not available, every call is refused with `stopped_by_user` and `reason: 'ended-outside'` until you pass
 * `keepIfEnded: false`: somebody changed the rule. End the approval that your app saved, then call with that option.
 */
export function releaseRoute(request: { routeId: string; mode?: 'remove' | 'dismiss'; home?: string; keepIfEnded?: boolean }): Promise<ReleaseRouteResult>;
export function confirmHandBack(request: { routeId: string; transfer: string; home?: string }): Promise<{ schemaVersion: 1; routeId: string; handedBack: true; claim: unknown }>;
export function cancelHandBack(request: { routeId: string; transfer: string; home?: string }): Promise<{ schemaVersion: 1; route: ServiceRoute }>;

/** Stores secret bytes privately; returns an opaque handle only. */
export const storeSecret:import('./embedding-contract.js').HostEmbeddingMethods['storeSecret'];
export const discardSecret:import('./embedding-contract.js').HostEmbeddingMethods['discardSecret'];
export const beginConfigurationDraft:import('./embedding-contract.js').HostEmbeddingMethods['beginConfigurationDraft'];
export const commitConfigurationDraft:import('./embedding-contract.js').HostEmbeddingMethods['commitConfigurationDraft'];
export const discardConfigurationDraft:import('./embedding-contract.js').HostEmbeddingMethods['discardConfigurationDraft'];
export const discardEarlierConfigurationDraft:import('./embedding-contract.js').HostEmbeddingMethods['discardEarlierConfigurationDraft'];
export const listProviders:import('./embedding-contract.js').HostEmbeddingMethods['listProviders'];
export const readConfigurationDraft:import('./embedding-contract.js').HostEmbeddingMethods['readConfigurationDraft'];
export const clearConfigurationInput:import('./embedding-contract.js').HostEmbeddingMethods['clearConfigurationInput'];
export function reviewRouteConsent(request:RouteRef):Promise<RouteConsentSnapshot&{subject:ProofSubject|null;approvalToken:string;expiresAt:string}>;
export function approveRouteConsent(request:RouteRef&{approvalToken:string;consentFactsDigest:string}):Promise<RouteView>;
export function listRoutes(request:{home:string;owner?:string}):Promise<{routes:RouteView[]}>;
export type {SecretBackend,HostCapabilities,HostCapabilityId,HostIdentity,ConfigurationDraft,ProviderInventory,ProviderConfiguration,ConfigurationMigrationReason,ConfigurationMigrationCandidate,ConfigurationMigration} from './embedding-contract.js';
export type {Adapter,AdapterDefinition,AdapterRequest,AdapterPlan,AdapterProofSession,ProofAttempt,ReadContext,SetupContext,AdmittedEffectContext,Receipt,Removal,Verification,Observation as AdapterObservation} from './adapter-contract.js';

/**
 * The awaited exact-origin host boundary (0.5.2). Declare `acknowledgeOrigin` on the factory to receive
 * a typed, authenticated request naming the exact validated origin, handle, generation and proof attempt,
 * plus the owner, provider, operation and local target scope. After an attempt that may have reached the
 * provider, Gozar can ask before the forwarding rule is in place, including after a restart. Retries in
 * one `ensureRoute` call reuse the acknowledgment for the same origin, handle and generation.
 * Bind your own service verifier's Host allowance to exactly `request.origin` and
 * answer only when that is done: publication verification (and therefore the published address) waits for
 * your well-formed acknowledgment, bounded by `originAckTimeoutMs` (default 10s). Anything else — no reply,
 * `acknowledged` not true, a thrown or refused handler, an aborted or timed-out call, or a stale echo
 * naming another origin, handle, generation or attempt — publishes nothing and withdraws the route with
 * its retained cleanup receipt. Not declared: verification starts exactly as before, immediately after
 * allocation. The request carries no credential; the reply grants no authority beyond permitting Gozar's
 * own verification of the origin it already validated.
 */
export type OriginAcknowledgmentRequest = {
  home: string;
  owner: string;
  providerId: string;
  handle: { kind: 'attached' | 'session' | 'durable'; id: string; generation: number };
  operationId: string | null;
  target: string;
  origin: string;
  attemptId: string;
};
export type OriginAcknowledgmentReply = {
  acknowledged: true;
  origin: string;
  handle: { id: string; generation: number };
  attemptId: string;
};
export type OriginAcknowledgmentHandler =
  (request: OriginAcknowledgmentRequest) => Promise<OriginAcknowledgmentReply>;

/**
 * A trusted host declaration of one optional runtime module an embedded adapter uses (0.5.2; the
 * registry's own adapter declarations name the packages and tested versions they need).
 * Modes are explicit and exclusive:
 *
 * - `{ kind: 'bundled', version, path }`: the host packages a TESTED read-only bundle (for example inside
 *   an AppImage) and hands its absolute module directory. Gozar proves the bundle's package manifest
 *   names the exact package and the exact declared version, loads the module entry in the host factory
 *   process AND in the detached route controller, and marks the declared install prerequisite satisfied
 *   without installing, writing or restarting anything. The bundle must include the module's native
 *   platform dependencies for the host's platform/architecture; a missing, unloadable or wrong-version
 *   bundle leaves the provider unavailable with a fixed plain reason and no install action.
 * - `{ kind: 'runtime-install' }`: the host explicitly says its install location is writable; Gozar may
 *   offer the approved artifact install step (host executor, `installer.execute`, pinned SHA-256).
 * - `{ kind: 'host-managed' }`: the host provides its own dependencies and Gozar offers no install step;
 *   a missing module is a fixed plain unavailability, never an impossible install action.
 *
 * No declaration: the SDK is loaded the ordinary way (installed check), but omission NEVER authorizes an install: a missing module is unavailable with a fixed plain reason and no install action; declare `runtime-install` to offer one. Declarations are trusted factory
 * options, never request data, and cross to a detached controller only as validated data in Gozar's
 * private bootstrap. Satisfying the prerequisite never claims account, route or address readiness, and
 * a provider's own CLI is never silently treated as a substitute for the embedded module it declared.
 */
export type BundledRuntimeModule = { kind: 'bundled'; version: string; path: string };
export type RuntimeModuleDeclaration = BundledRuntimeModule | { kind: 'runtime-install' } | { kind: 'host-managed' };

/** Trusted executable extension registry. Relative provider paths resolve under root/providers. */
/** Stable storage name for a host registry. `replaces` lists earlier registry ids whose saved configuration this registry carries forward once; it cannot name a published Gozar registry id. A saved input carries forward only when the provider's own current `provide-secret` / `provide-value` declaration still names that input id with the same role, and only when no route still holds the earlier configuration; otherwise `configuration_migration_required` is thrown and nothing changes. Without a lineage, storage stays bound to the registry content. */
export type RegistryLineage={id:string;replaces:string[]};
export type GozarOptions={registryLineage?:RegistryLineage;
  /** Where `forward` keeps its managed state: an absolute path. Without it, `forward` uses the default Gozar home. Calls that take `home` still take it themselves. */
  forwardHome?: string;manifest?: string | {providers: {id:string; module:string; definition:string}[]}; root?: string;secretBackend?:import('./embedding-contract.js').SecretBackend;hostCapabilities?:import('./embedding-contract.js').HostCapabilities;identity?:import('./embedding-contract.js').HostIdentity;
  /**
   * Existing canonical absolute directory for private runtime sockets. Defaults to `/tmp` (not TMPDIR). Every socket Gozar binds
   * lives here, never under the Gozar home, so the home's length does not matter; this directory's must leave the socket path
   * within 103 bytes, and a longer one is refused with invalid_input that says the most it can be.
   */
  socketDirectory?: string;
  /** Awaited exact-origin host boundary; see OriginAcknowledgmentRequest. */
  acknowledgeOrigin?: OriginAcknowledgmentHandler;
  /** Bound for one acknowledgment attempt, in milliseconds. Default 10_000. Used only when acknowledgeOrigin is declared. */
  originAckTimeoutMs?: number;
  /** Trusted declarations of packaged runtime modules an adapter embeds; see RuntimeModuleDeclaration. */
  runtimeModules?: Record<string, RuntimeModuleDeclaration>;
  /** Short TTL for cached provider detection, in milliseconds (1000..300000; default 15000). */
  detectionTtlMs?: number;};

// --- forward: publish an existing loopback listener as a managed public HTTPS route ---------------------------------
// The host owns its listener, its UI and its saved On/Off intent. Gozar owns selection, operation IDs, consent receipts,
// verification, recovery and cleanup. Nothing here carries a candidate token, consent digest or operation ID.

/** What Gozar may do for this request. Both fields are optional; the defaults are 'existing-only' and 'prefer-lasting'. */
export type ForwardPolicy = {
  /** 'existing-only' admits a provider that needs no account or whose existing account Gozar observed. 'allow-setup' also permits offering a real setup step; it is never a claim that sign-in succeeded. */
  accounts?: 'existing-only' | 'allow-setup';
  /** 'prefer-lasting' picks a ready persistent-provider route first, then a session. 'lasting' admits only a persistent-provider route; 'session' only a session. */
  lifetime?: 'prefer-lasting' | 'lasting' | 'session';
};

/** What the user must supply for one step. The matching answer is {approve} plus `value` or `secret` when the step asks for one. */
export type ForwardAnswerSpec =
  | { type: 'decision'; approve: 'boolean' }
  | { type: 'value'; format: 'https-origin' | 'domain' | 'text'; label: string | null; options: { value: string; label: string }[] | null }
  | { type: 'secret'; label: string | null };

/**
 * What a route approval discloses, typed for an app to show. Read from the consent snapshot: exactly the values the approval
 * digest covers, so changing any of them asks for approval again.
 */
export type ApprovalDisclosures = {
  /** Who can open the address. */
  reach: Reach;
  transport: Properties['transport'];
  /** Where TLS ends: at this app's endpoint, at the provider, or unknown. */
  tlsEndsAt: Properties['traffic']['tlsTermination'];
  /** Who can read the traffic: the provider (null when unknown), anyone else named, and who can see its metadata. */
  readers: { provider: boolean | null; others: string[]; metadata: string[] };
  cost: Cost;
  /** `canChange` is false only for a stable address. */
  address: { canChange: boolean; stability: Properties['address']['stability']; scope: string; conditions: string[]; ports: number[] | null };
};

/** The one decision before a route is published: approve its disclosure or decline. */
export type ForwardConsentAction = {
  step: 'approve-route';
  kind: 'consent';
  label: string;
  help: string;
  disclosure: Disclosure;
  facts: Fact[];
  /** What the approval covers, typed; null when the provider gave no consent snapshot. */
  disclosures: ApprovalDisclosures | null;
  /** The loopback listener that will be published, as host:port. */
  target: string;
  answer: { type: 'decision'; approve: 'boolean' };
};

/** One provider setup step. Render `label`, `help`, `instructions`, `href` and `disclosure`; collect what `answer` asks for. */
export type ForwardSetupAction = {
  step: string;
  kind: Action['kind'];
  label: string;
  help: string | null;
  instructions: string | null;
  href: string | null;
  obtainUrl: string | null;
  person?: SetupPersonCopy;
  disclosure: Disclosure | null;
  facts: Fact[];
  answer: ForwardAnswerSpec;
};

/** One user step to render. Never an approval until the user answers it. */
export type ForwardAction = ForwardConsentAction | ForwardSetupAction;

/** The user's decision. `approve: false` declines and stops the run. A secret is stored by Gozar and never echoed. */
export type ForwardAnswer =
  | { approve: boolean }
  | { approve: true; value: string }
  | { approve: true; secret: string };

/**
 * `onAction` runs inside `forward` for each step and returns the answer; an unanswered or unknown step is never approval.
 * A step of kind 'open-url' or 'instructions' is done elsewhere, and Gozar looks every two seconds whether it is done. Then the
 * next step comes by itself: `signal` aborts, so take the shown step back; its answer is ignored.
 */
export type ForwardActionHandler = (action: ForwardAction, context: { signal: AbortSignal }) => ForwardAnswer | Promise<ForwardAnswer>;

export type ForwardRequest = {
  /** 1 to 64 lowercase letters, digits or hyphens. Within one state scope, the same `app` is the same managed service. */
  app: string;
  /** The loopback port the host already listens on. */
  port: number;
  policy?: ForwardPolicy;
  onAction?: ForwardActionHandler;
  /** The configuration owner: provider settings and credentials saved under this owner are used. Default `forward:<app>`. */
  owner?: string;
  /** The id of a lasting provider route. Default `forward-<app>`; an adopted lasting route keeps its own. */
  routeId?: string;
  /** What guards the target, shown in the approval and part of it. Default 'unknown'. */
  protection?: RouteProtection;
  /**
   * The app's name as a person knows it, such as "DataConnect": 1 to 64 printable characters. It goes where a way's confirmation
   * says `{app}`. Default 'This app'. It is only shown; it is no part of what an approval covers.
   */
  appName?: string;
  /** An existing route of this owner, by exact handle, to take into the managed record (see `forward.start`). */
  adopt?: Handle;
};

/** What guards the published target: the app's own statement. */
export type RouteProtection = 'sign-in-required' | 'open' | 'unknown';

/** What the app needs from an address. Default: internet reach over HTTPS, an address that may change. */
export type RouteNeeds = {
  reach?: 'internet' | 'tailnet' | 'lan';
  /** 'http' only with reach 'lan'. */
  transport?: 'https' | 'http';
  /** false: only ways whose address stays the same. */
  addressMayChange?: boolean;
};

/** `forward.start` takes the same request without `onAction`: steps are answered through `route.answer`. */
export type ManagedRouteRequest = Omit<ForwardRequest, 'onAction'> & {
  needs?: RouteNeeds;
  /** A way id from `plan()`: only that provider and kind is used. An address the owner runs is used only when chosen. */
  way?: string;
};

/** One way to reach the app, as `plan()` lists it. */
export type RouteWay = {
  /** provider:kind, what `forward.start({ way })` takes. */
  id: string;
  kind: 'durable' | 'session' | 'attached';
  lifetime: 'lasting' | 'session';
  /**
   * The way in a person's words; show them as they are. `name` is its title (the adapter label when its definition gives no
   * person words). `address` says what you get, `cost` what it costs and whether it needs an account, `needs` what must already
   * be on this computer, and `readers` who can read what passes through; each is null when the definition gives no person words.
   * `confirm` is what to show the first time the way turns on, with the app's name in its body (see `appName`), or null.
   * `support` is plain technical text, one fact per line: keep it behind a "Copy details for support" button, not on the page.
   */
  words: { name: string; address: string | null; cost: string | null; needs: string | null; readers: string | null;
    confirm: { title: string; body: string } | null; support: string };
  facts: { id: string; label: string; value: string | number | boolean | null }[];
  /** How many steps the person takes before it is on; 0 when it is ready and already approved. */
  steps: number;
  asks: ('approve' | 'value' | 'choice' | 'secret' | 'open')[];
  reach: 'internet' | 'tailnet' | 'lan' | 'this-device' | 'unknown' | null;
  addressMayChange: boolean;
  /** What approving this way would cover, typed; null when the provider gave no consent snapshot. */
  disclosures: ApprovalDisclosures | null;
};

/** A way that is not offered, with the observed facts that keep it out. */
export type RouteWayAbsence = { way: string | null; provider: string | null; kind: string | null; missing: string[];
  policyChanges: ForwardPolicy | null };

export type RoutePlanRequest = { app: string; port: number; needs?: RouteNeeds; protection?: RouteProtection; owner?: string; policy?: ForwardPolicy;
  /** The app's name as a person knows it; see `ForwardRequest.appName`. Default 'This app'. */
  appName?: string };

/** One step for the person. `id` is stable across restarts; `revision` changes whenever its content changes. */
export type RouteStep = {
  id: string;
  revision: string;
  /** The run generation the step belongs to; an answer must name it. */
  generation: number;
  kind: 'approve' | 'value' | 'secret' | 'choice' | 'open' | 'wait';
  /** Why an approval is asked: null for a setup or wait step. */
  reason: null | 'first-time' | 'changed' | 'library-updated' | 'approval-ended' | 'unknown';
  /**
   * What to show. For a route approval whose way has its own words, `title` and `body` are that way's confirmation with the app's
   * name in it, and `help` is null. A setup step of a built-in way says in plain words what to do, for somebody who does not
   * know the provider, and `help` says when the next step comes by itself. `support` is plain technical text for a "Copy details for support" button, never the page. It is absent
   * on a step whose way has no such words.
   */
  words: { title: string | null; body: string | null; help: string | null; field?: string; support?: string | null };
  /**
   * The provider's facts, then, for a setup step, every value the step acts on (`source: 'action'`, ids `action.<field>`): its
   * command (one row, quoted as a shell takes it), programs, connection, listener, permissions, requests, the thing it acts on and
   * what it changes. These are the values its approval covers; the page it opens is `link`, its accepted values `options`.
   */
  facts: Fact[];
  /** The route approval (kind 'approve', reason set): what it covers, typed. Absent on setup steps, whose values are in `facts`. */
  disclosures?: ApprovalDisclosures | null;
  /** kind 'choice': the accepted values. */
  options?: { value: string; label: string }[];
  /** kind 'value': the kind of text Gozar validates. */
  format?: string;
  link?: string;
  /** The secret store was locked or unavailable: nothing was stored; enter the value again. */
  blocked?: 'secret-store-unavailable';
  /** kind 'wait': whether an approved setup step took effect cannot be read back yet; nothing is retried meanwhile. */
  outcome?: 'unknown';
  /** kind 'approve' for a route: the loopback listener, as host:port. */
  target?: string;
  /** kind 'approve' for a route: who can reach the address, and from where Gozar checks it. */
  reach?: Reach;
  check?: { vantage: string };
};

/** What the person supplied for the shown step. `approve: false` declines (and stops a wait step). */
export type RouteStepAnswer =
  | { approve: boolean }
  | { value: string }
  | { choice: string }
  | { secret: string };

/** The answer and the exact identity of the current step. */
export type RouteAnswer = { stepId: string; stepRevision: string; generation: number } & RouteStepAnswer;

/** May any route of this app be reachable now. Only 'none' means not. */
export type RouteExposure = 'none' | 'applying' | 'published' | 'unknown';

/** The status object: plain JSON. `status` is 'on' exactly when `address` is non-null. */
export type RouteSnapshot = {
  version: 1;
  app: string;
  /** Increases on every change. */
  revision: number;
  intent: 'on' | 'off';
  status: 'off' | 'starting' | 'needs-you' | 'on' | 'down' | 'stopping' | 'cleanup-unconfirmed';
  exposure: RouteExposure;
  /** The verified address, while its proof and route are valid. Internet and tailnet use HTTPS; a LAN route may use HTTP only if requested. */
  address: null | { url: string; reach: 'internet' | 'tailnet' | 'lan'; canChange: boolean; verifiedAt: string; validUntil: string;
    /** When the route itself ends (a session route's lifetime, UTC ISO-8601), or null for a lasting route or one that does not say. */
    expiresAt: string | null;
    check: { vantage: string; streaming: boolean } };
  way: null | { id: string; kind: 'durable' | 'session' | 'attached'; lifetime: 'lasting' | 'session'; words: { name: string }; provider: ForwardProvider };
  step: RouteStep | null;
  progress: null | { stage: 'checking' | 'opening' | 'proving'; words: string };
  /** 'app-not-listening': the route stands, but nothing listens on the app's own port, so every visitor gets an error. */
  down: null | { since: string | null; cause: 'network' | 'provider' | 'sleep' | 'address-changed' | 'app-not-listening' | 'unknown'; retrying: boolean; words: string };
  /** 'unconfirmed' with `next` while an earlier route's removal is unconfirmed after its provider withdrew it. */
  cleanup: { state: 'none' | 'unconfirmed' | 'confirmed'; next: null | { words: string; retrying: boolean } };
  protection: RouteProtection;
  /** The operation id of the current start or rebuild, as a host's own origin acknowledgment receives it. */
  operationId: string | null;
  /** Why a start ended: its typed code, message and, for requirements_unsatisfied, the per-provider rows. */
  error: null | { code: GozarErrorCode; message: string; nextAction?: Action; unmet?: ForwardUnmet[] };
};

/** The managed route `forward.start` returns at once. */
export type ManagedRoute = {
  snapshot(): RouteSnapshot;
  /** 'snapshot' delivers the current snapshot at once, then every new revision. The 0.5 events stay available. */
  on(type: 'snapshot', listener: (snapshot: RouteSnapshot) => void): ForwardUnsubscribe;
  on(type: 'change', listener: (event: ForwardChange) => void): ForwardUnsubscribe;
  on(type: 'down', listener: (event: ForwardDown) => void): ForwardUnsubscribe;
  on(type: 'back', listener: (event: ForwardBack) => void): ForwardUnsubscribe;
  on(type: 'action', listener: (action: ForwardAction) => void): ForwardUnsubscribe;
  on(type: 'halted', listener: (event: ForwardHalted) => void): ForwardUnsubscribe;
  /** Answer with the step from the snapshot. It is subject to the same current-step checks as the one-argument form. */
  answer(step: RouteStep, answer: RouteStepAnswer): Promise<RouteSnapshot>;
  /** Acts only on the current step; any other id, revision or generation rejects `step_changed` with `error.step`. */
  answer(answer: RouteAnswer): Promise<RouteSnapshot>;
  /** The person turned it off: remove the route, roll back uncommitted setup. Rejects cleanup_debt if removal is unconfirmed. */
  stop(): Promise<RouteSnapshot>;
  /** The app is shutting down: keep the intent, the route and any pending step for the next start. */
  release(options?: { deadlineMs?: number }): Promise<RouteSnapshot>;
};

/** A refused answer: the step changed. `step` is the current one (or null). */
export interface StepChangedError extends GozarThrownError { code: 'step_changed'; step: RouteStep | null }

/** Typed facts about the selected provider. `traffic.providerCanReadPayload` lets the app choose its own encryption. */
export type ForwardProvider = {
  id: string;
  label: string | null;
  ownership: RouteView['ownership'] | null;
  needsAccount: boolean | null;
  traffic: { tlsTermination: Properties['traffic']['tlsTermination']; providerCanReadPayload: boolean | null };
  address: { stability: Properties['address']['stability'] };
  cost: Cost;
};

/** A verified origin change since `forward` returned. `at` is when the new origin was verified. */
export type ForwardChange = { oldOrigin: string; newOrigin: string; at: string };
/** The route stopped verifying. `downSince` is when the outage was first observed. */
export type ForwardDown = { downSince: string };
/** The route verified again. `downSince` is the outage that ended; `at` is the recovery. */
export type ForwardBack = { downSince: string; at: string };
/** Recovery stopped: close this resource, settle any cleanup debt, then explicitly request a new run. */
export type ForwardHalted = { code: GozarErrorCode; downSince: string | null; retrying: false };
/** Stops one subscription. */
export type ForwardUnsubscribe = () => void;

/**
 * One managed run, including its initial and later user steps. Every property is current state.
 * Before first publication, kind, lifetime and provider are null. Metadata remains available during an outage.
 * url is the verified origin or null while unpublished; needsAction is the one waiting user step or null.
 */
export type ForwardRoute = {
  readonly url: string | null;
  readonly kind: 'durable' | 'session' | 'attached' | null;
  /** A persistent provider route or a session; neither promises uninterrupted access. */
  readonly lifetime: 'lasting' | 'session' | null;
  readonly provider: ForwardProvider | null;
  readonly downSince: string | null;
  readonly needsAction: ForwardAction | null;
  /** Answers the current step and returns this same resource. Rejects invalid_input when no step is pending. */
  resume(answer: ForwardAnswer): Promise<ForwardRoute>;
  /** First receives the persisted startup change and every verified change since forward returned, in order. */
  on(type: 'change', listener: (event: ForwardChange) => void): ForwardUnsubscribe;
  on(type: 'down', listener: (event: ForwardDown) => void): ForwardUnsubscribe;
  on(type: 'back', listener: (event: ForwardBack) => void): ForwardUnsubscribe;
  on(type: 'action', listener: (action: ForwardAction) => void): ForwardUnsubscribe;
  /** First subscription replays a terminal recovery failure if it already occurred. */
  on(type: 'halted', listener: (event: ForwardHalted) => void): ForwardUnsubscribe;
  /** Stops this run. Resolves on confirmed owned cleanup; rejects cleanup_debt otherwise. Retry close(). */
  close(): Promise<void>;
};

/** Why one considered provider cannot serve the policy. A closed vocabulary of observed facts. */
export type ForwardMissing = 'usage' | 'detect-only' | 'public-internet-https' | 'traffic-readability' | 'account' | 'ready route' | 'lasting route' | 'session route';
export type ForwardUnmet = {
  provider: string | null;
  kind: 'durable' | 'session' | 'attached' | null;
  missing: ForwardMissing[];
  /** A policy the caller may explicitly request instead, only when it would admit this provider. Never applied for you. */
  policyChanges: ForwardPolicy | null;
};
/** No provider meets the policy. `nextAction` is null: no setup step can satisfy it; choose a different policy to retry. */
export interface ForwardRequirementsError extends GozarThrownError { code: 'requirements_unsatisfied'; nextAction: null; unmet: ForwardUnmet[] }
/** Cleanup is not confirmed. Report that, not that the route is off, then retry `close()` or call `forward` again for this app. */
export interface ForwardCleanupDebtError extends GozarThrownError { code: 'cleanup_debt'; nextAction: Action }

/** Publish the listener on port. With onAction, user steps run inside the call. Returns one current resource. */
export function forward(request: ForwardRequest): Promise<ForwardRoute>;
export namespace forward {
  /** The managed route, returned at once; read `snapshot()` and answer steps by id. Invalid input throws. */
  function start(request: ManagedRouteRequest): ManagedRoute;
  /** The same as the package's `settle`. */
  function settle(request: SettleRequest): Promise<RouteSnapshot>;
  /** The same as the package's `plan`. */
  function plan(request: RoutePlanRequest): Promise<RouteWay[]>;
  namespace plan {
    function diagnostics(request: RoutePlanRequest): Promise<RouteWayAbsence[]>;
  }
}
/** The ways this app can be reached now, recommended first. Read-only: starts, writes and asks nothing. */
export function plan(request: RoutePlanRequest): Promise<RouteWay[]>;
export namespace plan {
  /** Every way that is not offered, with its reasons. */
  function diagnostics(request: RoutePlanRequest): Promise<RouteWayAbsence[]>;
}
export type SettleRequest = {
  app: string;
  /** The owner the route was started with. Omitted, it is read from the saved record; another owner is refused with route_conflict. */
  owner?: string;
  /**
   * 'off': the person turned the route off while the app is not running it. Gozar saves the stop, removes what the app left on
   * and confirms the removal, as `route.stop()` does. The next `forward.start` is a fresh run. Without it, settle removes
   * nothing the app still wants.
   */
  intent?: 'off';
  /**
   * How long settle may take, in ms (default 60000, at most 600000). It covers everything settle does: taking the app's
   * lock (which never waits), reading the saved record and its owner, and the provider calls. Whatever has not answered by
   * then leaves the stop saved as unconfirmed cleanup: settle takes at most 1 s more to save it, then resolves with
   * `cleanup_debt` and `cleanup.next`, and the next settle or `forward.start` retries the removal. When the save does not
   * finish in that second, settle still resolves: `status: 'cleanup-unconfirmed'`, `exposure: 'unknown'` and an error
   * saying the stop could not be saved. With `intent: 'off'`, a saved record that fails to read before the deadline rejects with its own
   * error, saying the stop was not saved.
   */
  deadlineMs?: number;
};
/**
 * Finish what a stopped or interrupted route of this app still owes: a stop cut short is finished and unconfirmed
 * removals are retried, even with the route turned off. Starts nothing. With `intent: 'off'` it also turns off a route
 * the app left on. Resolves with the snapshot; rejects with `busy` while a live process manages the app (stop that
 * route with `route.stop()`). `forward.start` settles first too.
 */
export function settle(request: SettleRequest): Promise<RouteSnapshot>;
/** From the persisted records alone, no live manager needed: may any route of this app (or `owner`) be reachable now. */
export function exposure(request: { app: string; owner?: string }): Promise<RouteExposure>;
/** Did this request reach the app through one of its routes? 'unknown' whenever Gozar cannot tell (see RequestIngress). */
export function ingress(request: unknown): { through: 'route'; routeKey: string } | { through: 'not-a-route' } | { through: 'unknown' };
/** True only for ingress 'not-a-route' (or `{ through: 'not-a-route' }`) with exposure 'none'. */
export function mayTreatAsLocal(request: { ingress: 'route' | 'not-a-route' | 'unknown' | { through: string }; exposure: RouteExposure }): boolean;
/** Managed lifecycle methods shared by configured and fixture APIs. */
export interface ManagedForwardMethods {
 /** The same `forward` as the package root, bound to this configured API: its registry, secret backend, host capabilities, identity and origin acknowledgment apply. */
 forward: typeof forward;
 /** The same `exposure` as the package root, over this factory's `forwardHome`. */
 exposure: typeof exposure;
 /** The same `plan` as the package root, over this factory's registry. */
 plan: typeof plan;
 /** The same `settle` as the package root, over this factory's `forwardHome`. */
 settle: typeof settle;
}
export function createGozar(options?: GozarOptions): import('./embedding-contract.js').HostEmbeddingMethods & ManagedForwardMethods & {
 catalogRoutes: typeof catalogRoutes; expose: (request:ExposeRequest)=>Promise<RouteView>;
 ensureRoute: typeof ensureRoute; adoptRoute: typeof adoptRoute; routeStatus: typeof routeStatus;
 closeRoute: typeof closeRoute; suspendRoute: typeof suspendRoute; watchRoutes: typeof watchRoutes;
 runSetupAction: typeof runSetupAction; readSetupOperation:typeof readSetupOperation; cancelSetupOperation:typeof cancelSetupOperation;
 inspectLegacyRoute: typeof inspectLegacyRoute;
 getRoutePreferences: typeof getRoutePreferences; setRoutePreferences: typeof setRoutePreferences;
 resolveClientAddress: typeof resolveClientAddress;
 reviewRouteConsent:typeof reviewRouteConsent;approveRouteConsent:typeof approveRouteConsent;
 listRoutes:typeof listRoutes;
};
