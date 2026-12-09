import {clearInputActions} from './embedding-setup.mjs';
import {inspectAdapter,detectAdapter,readContextFor,catalogRevisionOf} from './route-catalog.mjs';
import {availabilityFor,offeredFor,prerequisitesFor,configurationFor} from './embedding-state.mjs';
import {capabilityPrerequisites} from './embedding-prerequisites.mjs';
import {embeddingError} from './embedding-services.mjs';
import {catalogFactsFor} from './catalog-facts.mjs';
import {providerPresentation} from './adapter-runtime.mjs';
export async function listProviders(request,deps={},admission){
 if(!Array.isArray(deps.adapters))throw embeddingError('provider_unavailable');
 const platform=deps.platform??process.platform;const observedAt=new Date().toISOString();
 const owner=request.owner===undefined?deps.owner:request.owner;
 const read=await readContextFor(deps,request.home,platform,owner);
 const cache=deps.detection;
 const inspections=new Array(deps.adapters.length);
 // The call owns every provider callback, including writes behind configuration reads.
 const settled=await Promise.allSettled(deps.adapters.map(async (adapter,index)=>{
  let item, saved, detection=null;
  try {
   if(cache){
    // The cached detection path: the scoped configuration is read live (its revision keys the detection),
    // and a cold or expired row answers the retained or declared-unknown state: a poll never probes.
    const cached=await cache.provider({scope:{registryId:deps.registryId,home:request.home,owner,providerId:adapter.id,platform,adapter},
     readConfiguration:()=>deps.embeddingServices.readConfiguration({...request,owner,providerId:adapter.id}),
     detect:()=>detectAdapter(adapter,read,platform),explicit:request.refresh===true,admission});
    item=cached.inspection;saved=cached.saved;detection=cached.detection;
   }else{
    item=await inspectAdapter(adapter,read,platform);
    saved=await deps.embeddingServices.readConfiguration({...request,owner,providerId:adapter.id});
   }
  } catch(error) {
   if(error?.code!=='configuration_migration_required'||!error.migration)throw error;
   // A refused scope has no usable configuration or actions. Retain only the
   // adapter's static declaration when detection did not produce a snapshot.
   item??={adapter,properties:adapter.definition.capabilities??{},state:'unknown',actions:[],missingActions:[],live:false};
   inspections[index]=item;
   const {displayName,human,person,addressStability,idleTimeoutMs,needsAccount,accountFree,portInAddress,portNote}=providerPresentation(adapter,item.properties);
   const availability=Object.fromEntries(Object.keys(availabilityFor(adapter.definition)).map(kind=>[kind,
    {state:'unsupported',reason:'configuration_migration_required'}]));
   return {providerId:adapter.id,label:adapter.definition.label??adapter.id,reach:item.properties?.reach,
    transport:item.properties?.transport,displayName,copy:{human},person,offered:offeredFor(adapter.definition),addressStability,idleTimeoutMs,needsAccount,accountFree,portInAddress,portNote,
    availability,prerequisites:[],configuration:{known:false,reason:'configuration_migration_required',migration:error.migration},facts:catalogFactsFor(item)};
  }
  inspections[index]=item;
  const properties=item.properties;
  let actions=[...new Map([...item.actions,...(item.missingActions??[])].map(a=>[a.id,a])).values()];
  const decorate=action=>deps.decorateSetupAction?deps.decorateSetupAction({action,adapter,configuration:saved,draftId:null,inspection:item}):action;
  actions=await Promise.all([...actions,...clearInputActions(saved)].map(decorate));
  const configuration={...configurationFor(actions,saved,adapter.definition.inputRequirements),revision:saved.revision,scopeId:saved.scopeId};
  configuration.actions=actions.filter(a=>['provide-secret','provide-value','clear-input'].includes(a.kind));
  const prerequisites=[...prerequisitesFor(item,observedAt),...capabilityPrerequisites(adapter.definition,request.hostCapabilities??deps.hostCapabilities??{})];
  for(const prerequisite of prerequisites)if(prerequisite.remedy)prerequisite.remedy=await decorate(prerequisite.remedy);
  const availability=availabilityFor(adapter.definition);
  for(const kind of Object.keys(availability))if(availability[kind].state==='available'){
   const denied=prerequisites.find(p=>['denied','unsupported','unknown'].includes(p.state)&& (adapter.definition.requiredCapabilities??[]).includes(p.id));
   if(denied)availability[kind]={state:'unsupported',reason:`host-capability-${denied.state}`};
   else if(item.state!=='ready')availability[kind]={state:item.state,reason:`provider-${item.state}`};
  }
  // The honest detection freshness this row was served from: its actual checked-at (null when nothing was
  // observed yet), whether it is fresh, and whether an explicit refresh is in flight. A
  // `refresh: true` request owns the probes and awaits them.
  const {displayName,human,person,addressStability,idleTimeoutMs,needsAccount,accountFree,portInAddress,portNote}=providerPresentation(adapter,properties);
  const row={providerId:adapter.id,label:adapter.definition.label??adapter.id,reach:properties?.reach,transport:properties?.transport,displayName,copy:{human},person,offered:offeredFor(adapter.definition),addressStability,idleTimeoutMs,needsAccount,accountFree,portInAddress,portNote,availability,prerequisites,configuration,facts:catalogFactsFor(item)};
  if(detection)row.detection=detection;
  return row;
 }));
 const providers=settled.map(result=>{if(result.status==='rejected')throw result.reason;return result.value;});
 return {schemaVersion:1,catalogRevision:catalogRevisionOf(inspections,platform),observedAt,providers};
}
