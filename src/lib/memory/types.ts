export type LifePace = 'calm' | 'balanced' | 'fast';
export type MemoryPatch = {
  bio_summary?: string;
  vibe_style?: string;
  life_pace?: LifePace;
  core_traits?: Record<string,string>;
  preferences?: string[];
  open_loops?: { topic: string; context?: string; status?: 'open' | 'resolved' }[];
  blind_spots?: { area: string; priority?: number; resolved?: boolean }[];
};
export type HotMemory = {
  revision: string;
  bio_summary: string;
  vibe_style: string;
  life_pace: LifePace;
  core_traits: Record<string,string>;
  preferences: string[];
  open_loops: { topic: string; context: string | null }[];
  blind_spots: { area: string; priority: number }[];
};
export type ApplyMemoryResult = 'applied' | 'duplicate' | 'stale' | 'invalid_source';
type VaultFence = 'invalid' | 'ambiguous' | 'stale' | 'stale_turn';
export type VaultSaveResult = { status: 'saved'; key: string } | { status: VaultFence | 'exists' };
export type VaultRecallResult = { status: 'found'; title: string; content: string } | { status: VaultFence | 'missing' };
