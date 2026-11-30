import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('MemoryMirror delegates PIN reveal to a separate POST, and never reads vault contents',async()=>{
  const source=await readFile(new URL('../src/components/memory-mirror.tsx',import.meta.url),'utf8').catch(error=>{
    if(error.code!=='ENOENT') throw error;
    return '';
  });
  assert.match(source,/export function MemoryMirror\(/);
  assert.match(source,/fetch\('\/api\/memory'/);
  assert.match(source,/fetch\('\/api\/memory\/vault',\{\s*method:'POST'/);
  assert.doesNotMatch(source,/vault_recall|localStorage|sessionStorage/);
});
