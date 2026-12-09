import type {GozarOptions,createGozar} from './route-contract.js';
export type JsonValue=null|boolean|number|string|JsonValue[]|{[key:string]:JsonValue};
export interface TestingEffectContext {signal:AbortSignal;fixture:true}
export interface TestingEffect {kind:string;operation:string;handle(input:JsonValue,context:TestingEffectContext):Promise<JsonValue>}
/** Exact initial SDK effect operations. Handler input may include synthetic credentials; trace never does. */
export type ListenerEffectRequest =
 | {kind:'sdk-listener';operation:'detect';input:Record<string,never>}
 | {kind:'sdk-listener';operation:'open';input:{options:{addr:string;authtoken:string;domain?:string;proto?:'tcp'|'tls';remote_addr?:string}}}
 | {kind:'sdk-listener';operation:'read'|'close';input:{handle:string}};
export type ListenerEffectResult = {available:boolean}|{handle:string;url:string}|{present:false}|{present:true;url:string}|{closed:boolean}|{error:{code:string}};
export type NetworkEffectRequest =
 | {kind:'network';operation:'fetch';input:{url:string;method:string;headers:Record<string,string>}}
 | {kind:'network';operation:'exchange';input:{endpoint:string;transport:'tcp'|'tls';bytes:string;pinnedCertificate:string|null;deadlineMs:number}};
export type NetworkEffectResult =
 | {status:number;headers:Record<string,string>;chunks:{data:string;delayMs:number}[]}
 | {bytes:string;certificate?:string};
export type ProcessEffectRequest =
 | {kind:'process-runtime';operation:'detect';input:{program:string}}
 | {kind:'process-runtime';operation:'open';input:{program:string;args:string[];credential:string;origin:string;target:string;deadlineMs:number}}
 | {kind:'process-runtime';operation:'read'|'close';input:{handle:string}};
export type ProcessEffectResult={available:boolean}|{handle:string}|{present:boolean}|{closed:boolean};
export type LocalApiEffectRequest={kind:'local-api';operation:'request';input:{path:string;method:string;headers:Record<string,string>;body:JsonValue}};
export type LocalApiEffectResult={status:number;headers:Record<string,string>;body:string};
export type RecipeProbeRequest={kind:'recipe';operation:'probe';input:{recipe:JsonValue}};
export type RecipeProbeResult={stdout:string;stderr:string;exitCode:number};
/** The LAN interface inventory: `recipe/probe` for a recipe of kind `interfaces` returns this document as JSON on stdout with exit code 0. */
export type InterfaceInventoryDocument={interfaces:Record<string,{address:string;internal:boolean;family?:string;netmask?:string;mac?:string;cidr?:string|null}[]>};
/** Long-running fixtures return an actual harmless child PID; the normal owned-PID ledger still governs removal. */
export type SpawnEffectRequest=
 |{kind:'spawn';operation:'run';input:{program:string;args:string[];longRunning:boolean}}
 |{kind:'spawn';operation:'read';input:{handle:string}}
 |{kind:'spawn';operation:'close';input:{handle:string;signal:string}};
export type SpawnEffectResult={stdout:string;stderr:string;exitCode:number}|{stdout:string;stderr:string;exitCode:null;handle:string;pid:number}|{present:boolean;exitCode?:number}|{closed:boolean};
export type ArtifactEffectRequest=
 |{kind:'artifact';operation:'fetch';input:{artifact:NonNullable<import('./route-contract.js').Action['artifact']>}}
 |{kind:'artifact';operation:'execute';input:{artifact:NonNullable<import('./route-contract.js').Action['artifact']>;effects:NonNullable<import('./route-contract.js').Action['effects']>;bytes:string}};
export type ArtifactEffectResult={bytes:string}|{executed:boolean;exitCode:number};
/** The configured route API, including the managed methods, all backed by the declared fixture effects. */
export interface TestingHarness {gozar:ReturnType<typeof createGozar>;events:{sequence:number;kind:string;operation:string;state:'requested'|'completed'|'failed';fixture:true}[];close():Promise<void>}
/** The managed methods use the supplied absolute forwardHome or an isolated temporary home owned by this harness. */
export function createTestingGozar(options:GozarOptions&{effects:TestingEffect[]}):Promise<TestingHarness>;
export interface TestingClock {
  now(): number;
  monotonicNow(): number;
  advance(ms: number): void;
  sleep(ms: number): Promise<void>;
}
export interface TestingProcess {
  pid: number;
  parentPid: number | null;
  label: string | null;
  state: 'running' | 'exited';
  orphaned: boolean;
  exitCode: number | null;
  signal: 'SIGKILL' | null;
}
export type TestingProviderEvent =
  | { kind: 'issue' | 'rotate'; origin: string }
  | { kind: 'exit'; code?: number }
  | { kind: 'restart'; origin?: string };
export interface TestingProvider {
  pid: number | null;
  origin: string | null;
  generation: number;
  running: boolean;
  remaining: number;
}
export interface TestingWorld {
  clock: TestingClock;
  network: {
    networkInterfaces(): InterfaceInventoryDocument['interfaces'];
    change(interfaces: InterfaceInventoryDocument['interfaces']): void;
  };
  effects: TestingEffect[];
  processTable: {
    spawn(options?: { parentPid?: number | null; label?: string | null }): number;
    read(pid: number): TestingProcess | null;
    list(): TestingProcess[];
    exit(pid: number, code?: number): boolean;
    kill9(pid: number): boolean;
  };
  provider: {
    read(id: string): TestingProvider | null;
    next(id: string): TestingProvider | null;
  };
  secretBackend: import('./embedding-contract.js').SecretBackend;
}
export function createTestingWorld(options?: {
  now?: number;
  monotonicNow?: number;
  interfaces?: InterfaceInventoryDocument['interfaces'];
  providers?: Record<string, readonly TestingProviderEvent[]>;
}): TestingWorld;
export function fakeRegistry(options:{id:string;label?:string;kinds:import('./route-contract.js').Usage['kind'][];reach:Exclude<import('./route-contract.js').Reach,'unknown'>;transport?:import('./route-contract.js').Properties['transport'];protocols?:import('./route-contract.js').Requirements['protocols'];dir?:string;facts?:import('./route-contract.js').Fact[];setupActions?:import('./route-contract.js').Action[];proofProtocol?:'http'|'echo'}):Promise<{manifest:NonNullable<GozarOptions['manifest']>;root:string;cleanup():Promise<void>}>;
export function fakeRouteScenarios(options?:{target?:string;now?:number}):import('./route-contract.js').RouteView[];
export function fakeReadContext(options?:{home?:string;probeOk?:boolean;verified?:boolean;now?:()=>number}):import('./adapter-contract.js').ReadContext;
export function createReadContext(options?:Record<string,unknown>):import('./adapter-contract.js').ReadContext;
/** Lower-level fixture factory retained for tests that inject individual local boundaries. */
export function createRouteApi(options?:GozarOptions&Record<string,unknown>):ReturnType<typeof createGozar>;
