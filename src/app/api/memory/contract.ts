export type LifePace = 'calm'|'balanced'|'fast';
export type MemoryMirrorView = {
  revision: string|null;
  bio_summary: string;
  life_pace: LifePace;
  core_traits: Record<string,string>;
  preferences: {position:number;value:string}[];
  open_loops: {id:string;topic:string;context:string|null}[];
  vault_count: number;
};
export type MemoryMirrorChange =
  | {kind:'bio';expected:string;value:string|null}
  | {kind:'pace';expected:LifePace;value:LifePace}
  | {kind:'trait';key:string;expected:string;value:string|null}
  | {kind:'preference';position:number;expected:string;value:string|null}
  | {kind:'loop';id:string;action:'resolve'|'delete'};
export type MemoryMirrorUpdate = 'applied'|'unchanged'|'stale'|'missing'|'duplicate';
export type MemoryVaultTitles = {status:'ok';titles:string[]}|{status:'pin_required'|'invalid'|'blocked'};
export type MemoryMirrorRpcFunctions = {
  get_memory_mirror:{Args:Record<never,never>;Returns:MemoryMirrorView};
  update_memory_mirror:{Args:{p_revision:string|null;p_change:MemoryMirrorChange};Returns:MemoryMirrorUpdate};
  get_memory_vault_titles:{Args:{p_pin:string|null};Returns:MemoryVaultTitles};
};
