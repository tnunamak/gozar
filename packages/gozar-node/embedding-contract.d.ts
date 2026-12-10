import type {Configuration,Reach,Properties,Prerequisite,Fact,Action,Availability} from './route-contract.js';
/** Additive host embedding contract for Gozar 0.4.0. Trusted host APIs only. */
export type Observation<T> = {known:true;value:T}|{known:false;reason:string};
export type HostCapabilityId = 'installer.execute'|'privilege.elevate'|'secrets.backend'|'runtime.attached'|'runtime.durable'|(string & {});
export type HostCapabilities = Partial<Record<HostCapabilityId,Observation<boolean|string>>>;
export interface HostIdentity {instanceId:string;bootId:string}
export interface SecretBackend {
 put(request:{scopeId:string;inputId:string;revision:string;bytes:Uint8Array}):Promise<{handle:string}>;
 withSecret<T>(request:{scopeId:string;handle:string},use:(bytes:Uint8Array)=>Promise<T>):Promise<T>;
 presence(request:{scopeId:string;handle:string}):Promise<Observation<boolean>>;
 delete(request:{scopeId:string;handle:string}):Promise<{deleted:boolean}>;
}
export interface ConfigurationSnapshot {revision:string;scopeId:string;values:Record<string,string>;credentials:Record<string,Observation<boolean>>}
export interface ConfigurationRequest {home:string;owner?:string;providerId:string;expectedConfigurationRevision:string;draftId?:string}
export type DetectionFreshness={checkedAt:string|null;fresh:boolean;refreshing:boolean};
export interface ConfigurationDraft {draftId:string;scopeId:string;baseRevision:string;configuration:Configuration;detection?:DetectionFreshness}
export type ConfigurationMigrationReason = 'ambiguous'|'incompatible'|'taken'|'conflict'|'absent'|'inflight'|'in_use'|'retired';
export interface ConfigurationMigrationCandidate {
 fromRegistryId:string;draftIds:string[];setupOperationIds:string[];uses:number;
 /** Earlier journals without a verifiable public operation id cannot be addressed through current setup calls. */
 unaddressableSetupOperations?:number;
}
export interface ConfigurationMigration {
 reason:ConfigurationMigrationReason;candidates:ConfigurationMigrationCandidate[];
 recovery?:{available:false;reason:'unaddressable_setup_operations'};
}
/** Normal configurations keep their existing flat runtime shape; a refusal carries no saved inputs or actions. */
export type ProviderConfiguration = (Configuration&{known?:true})|
 {known:false;reason:'configuration_migration_required';migration:ConfigurationMigration};
export interface HostEmbeddingMethods {
 storeSecret(request:ConfigurationRequest&{inputId:string;scopeId:string;bytes:Uint8Array}):Promise<{handle:string;configurationRevision:string;scopeId:string}>;
 readConfigurationDraft(request:{home:string;owner?:string;providerId:string;draftId:string;refresh?:boolean}):Promise<ConfigurationDraft>;
 clearConfigurationInput(request:ConfigurationRequest&{draftId:string;inputId:string;approval:{kind:'setup';digest:string;disclosureRevision:string;consentFactsDigest:string}}):Promise<Configuration&{detection?:DetectionFreshness}>;
 beginConfigurationDraft(request:ConfigurationRequest&{refresh?:boolean}):Promise<ConfigurationDraft>;
 commitConfigurationDraft(request:ConfigurationRequest&{draftId:string}):Promise<Configuration&{detection?:DetectionFreshness}>;
 discardConfigurationDraft(request:{home:string;owner?:string;providerId:string;draftId:string}):Promise<{discarded:boolean}>;
 /** Discards only the exact draft in a declared predecessor scope, including retryable draft-owned secret cleanup.
  * A repeat after this same lineage adopted the record returns false without mutation; a rival claim is refused. */
 discardEarlierConfigurationDraft(request:{home:string;owner?:string;providerId:string;fromRegistryId:string;draftId:string}):Promise<{discarded:boolean}>;
 discardSecret(request:{home:string;handle:string}):Promise<{discarded:boolean}>;
 /** Trusted host decision: carry the one earlier configuration saved under `fromRegistryId` into the stable scope. Refuses with configuration_migration_required when nothing matches, the provider's current declaration does not name the saved inputs with the same role, a draft, operation or route reservation is open, another lineage already claimed it, or a configuration already exists. */
 adoptConfiguration(request:{home:string;owner?:string;providerId:string;fromRegistryId:string}):Promise<Configuration>;
 listProviders(request:{home:string;owner?:string;hostCapabilities?:HostCapabilities;refresh?:boolean}):Promise<{schemaVersion:number;catalogRevision:string;observedAt:string;providers:ProviderInventory[]}>;
}
export interface ProviderInventory {
 providerId:string;label:string;reach:Reach;transport:Properties['transport'];
 displayName:Observation<string>;
 /** The way in a person's words, as its definition gives them; each is not-declared when the definition gives none. */
 person:{title:Observation<string>;sentenceName:Observation<string>;address:Observation<string>;cost:Observation<string>;needs:Observation<string>;readers:Observation<string>;
  /** What the first turn-on asks the person; the body starts with `{app}`, where the app's name goes. */
  confirm:Observation<{title:string;body:string}>};
 /** Whether this release offers the way. Setup, device and host readiness are reported separately in availability. */
 offered:Observation<boolean> & {reason?:string};
 copy:{human:{name:Observation<string>;address:Observation<string>;summary:Observation<string>;setup:Observation<string>}};
 addressStability:Observation<'stable'|'ephemeral'>;
 idleTimeoutMs:Observation<number|null>;
 needsAccount:Observation<boolean>;
 /** Whether the account the way needs costs nothing. Unknown with reason `no-account` when it needs none, `not-declared` when its cost is not settled. */
 accountFree:Observation<boolean>;
 /** Whether the address this way gives carries a port number other than 443. Unknown with reason `decided-at-start` when the way picks 443 or another port as it starts, `not-declared` when nothing says. */
 portInAddress:Observation<boolean>;
 /** What a person reads beside the way while its address has or may have a port number, as Gozar wrote it; null when it has none. */
 portNote:string|null;
 availability:Availability;
 prerequisites:Prerequisite[];configuration:ProviderConfiguration;facts:Fact[];
 /** Present when the host factory caches polling reads: the honest freshness of this row's detection. */
 detection?:DetectionFreshness;
}
export interface RouteBinding {authority:'adapter'|'owner'|'unknown';target:Observation<string>;remedy:Action|null}
