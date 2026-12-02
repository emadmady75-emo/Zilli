export const reactions=['❤️','😂','🌹','🔥','👍','😮','😢'] as const;
export type Reaction=(typeof reactions)[number];
export const isReaction=(value:unknown):value is Reaction=>reactions.some(emoji=>emoji===value);
