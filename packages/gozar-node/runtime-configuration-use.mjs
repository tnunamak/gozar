import {createEmbeddingServices,embeddingError} from './embedding-services.mjs';
import {custodianHoldsUse} from './registry-lineage.mjs';
// Confirmed removal may release an old registry's exact metadata reservation.
// This operation never resolves, imports or deletes credential bytes.
export async function releaseRecordedConfigurationUse(request,runtime={}){
 const {registryId,...scope}=request;
 if(registryId!==undefined&&(typeof registryId!=='string'||!registryId.trim()))throw embeddingError('invalid_input');
 // An earlier release of this runtime's lineage registered the use under the same stable custodian, not under its own registry id.
 const matching=registryId===undefined||registryId===runtime.registryId||!!runtime.lineage&&await custodianHoldsUse(scope,runtime);
 const services=matching&&runtime.embeddingServices?runtime.embeddingServices:
  registryId?createEmbeddingServices({registryId}):null;
 if(typeof services?.releaseConfigurationUse!=='function')throw embeddingError('secret_backend_unavailable');
 await services.releaseConfigurationUse(scope);
}
