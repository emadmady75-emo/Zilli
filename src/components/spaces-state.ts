import { useCallback, useEffect, useRef, useState } from 'react';
import { parseSpaceId, type Space, type SpaceFields, type SpacePatch } from '@/lib/spaces/contracts';

function writeRoom(id:string|null, clearPulse=false) {
  const url=new URL(window.location.href);
  if(id) url.searchParams.set('space',id);
  else url.searchParams.delete('space');
  if(clearPulse) url.searchParams.delete('pulse');
  if(url.href!==window.location.href) window.history.replaceState(window.history.state,'',url);
}

export function useSpaces() {
  const [selected,setSelected]=useState<string|null|undefined>(undefined);
  const [spaces,setSpaces]=useState<Space[]|null>(null);
  const [listState,setListState]=useState<'loading'|'ready'|'error'>('loading');
  const requestId=useRef(0);
  const alive=useRef(false);
  const select=useCallback((id:string|null)=>{
    writeRoom(id);
    setSelected(id);
  },[]);
  const refresh=useCallback(async()=>{
    const id=++requestId.current;
    setListState('loading');
    try {
      const response=await fetch('/api/spaces',{cache:'no-store'});
      if(!response.ok) throw new Error('Spaces unavailable');
      const {spaces:items}=await response.json() as {spaces:Space[]};
      if(!Array.isArray(items)) throw new Error('Invalid spaces response');
      if(requestId.current!==id) return;
      setSpaces(items.filter(item=>!item.is_archived));
      setListState('ready');
    } catch {if(requestId.current===id) setListState('error');}
  },[]);
  useEffect(()=>{
    alive.current=true;
    const query=new URLSearchParams(window.location.search);
    const pulse=query.get('pulse')==='1';
    const id=pulse?null:parseSpaceId(query.get('space')??undefined)??null;
    writeRoom(id,pulse);
    setSelected(id);
    void refresh();
    return ()=>{alive.current=false;requestId.current++;};
  },[refresh]);

  const space=spaces?.find(item=>item.id===selected)??null;
  useEffect(()=>{
    if(selected && spaces && !space) select(null);
  },[selected,spaces,space,select]);

  async function mutate(method:'POST'|'PATCH'|'DELETE', id?:string, fields?:SpaceFields|SpacePatch) {
    const response=await fetch(id?`/api/spaces/${encodeURIComponent(id)}`:'/api/spaces',{
      method,
      ...(fields?{headers:{'Content-Type':'application/json'},body:JSON.stringify(fields)}:{}),
    });
    if(!response.ok) throw new Error('Space update failed');
    const item=method==='DELETE'?null:(await response.json() as {space:Space}).space;
    if(!alive.current) return;
    setSpaces(items=>item&&!item.is_archived?[item,...(items??[]).filter(space=>space.id!==item.id)]:items?.filter(space=>space.id!==id)??null);
    if(method==='POST'&&item) select(item.id);
    // Refresh advances the request ID; a pre-mutation list response can't undo the write.
    void refresh();
  }

  return {space, spaces, listState, refresh, select, mutate, waiting:selected===undefined||!!(selected&&!spaces)};
}

export type SpacesState=ReturnType<typeof useSpaces>;
