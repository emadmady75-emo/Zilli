export const spaceIcons=['briefcase','code','lightbulb','rocket','wallet','heart','folder'] as const;
export const spaceColors=['indigo','emerald','amber','rose','sky','violet'] as const;
export type SpaceIcon=(typeof spaceIcons)[number];
export type SpaceColor=(typeof spaceColors)[number];
export type Space={id:string;user_id:string;title:string;goal:string|null;icon:SpaceIcon;color:SpaceColor;is_archived:boolean;created_at:string;updated_at:string;message_count?:number};
export type SpaceFields=Pick<Space,'title'|'goal'|'icon'|'color'>;
export type SpacePatch=Partial<SpaceFields&Pick<Space,'is_archived'>>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function parseSpaceId(value:unknown):string|null|undefined {
  if(value===undefined||value==='main')return null;
  return typeof value==='string'&&uuid.test(value)?value.toLowerCase():undefined;
}
const bounded=(value:unknown,max:number)=>typeof value==='string'&&value.length<=max*2&&!/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)&&[...value.trim()].length<=max;
export function spaceFields(value:unknown,create:true):SpaceFields|null;
export function spaceFields(value:unknown,create:false):SpacePatch|null;
export function spaceFields(value:unknown,create:boolean):SpacePatch|null {
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const row=value as Record<string,unknown>,keys=Object.keys(row);
  const allowed=['title','goal','icon','color',...(!create?['is_archived']:[])];
  if(!keys.length||keys.some(key=>!allowed.includes(key)))return null;
  const result:SpacePatch={};
  if(create||Object.hasOwn(row,'title')){
    if(!bounded(row.title,80)||typeof row.title!=='string'||!row.title.trim())return null;
    result.title=row.title.trim();
  }
  if(create||Object.hasOwn(row,'goal')){
    const goal=row.goal;
    if(goal!==undefined&&goal!==null&&!bounded(goal,280))return null;
    result.goal=typeof goal==='string'?goal.trim()||null:null;
  }
  if(create||Object.hasOwn(row,'icon')){
    const icon=row.icon??(create&&row.icon===undefined?'briefcase':null);
    if(!spaceIcons.includes(icon as SpaceIcon))return null;
    result.icon=icon as SpaceIcon;
  }
  if(create||Object.hasOwn(row,'color')){
    const color=row.color??(create&&row.color===undefined?'indigo':null);
    if(!spaceColors.includes(color as SpaceColor))return null;
    result.color=color as SpaceColor;
  }
  if(Object.hasOwn(row,'is_archived')){
    if(typeof row.is_archived!=='boolean')return null;
    result.is_archived=row.is_archived;
  }
  return result;
}
