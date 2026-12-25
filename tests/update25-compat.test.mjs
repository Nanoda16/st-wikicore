import test from 'node:test';
import assert from 'node:assert/strict';
import { SettingsStore } from '../src/config/settings-store.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { chatCompletionTurn } from '../src/write-path/api-client.js';

test('关闭 JSON 强制格式按接口保存，重载后反映到请求体；异配置不受影响', async () => {
  const db = new MemoryStorageAdapter(), store = new SettingsStore(db);
  await store.load();
  await store.update(d => {
    Object.assign(d.api.profiles[0], { model:'test', baseUrl:'https://example.invalid/v1', disableResponseFormatJson:true });
    d.api.profiles.push({...d.api.profiles[0], id:'control-profile', disableResponseFormatJson:false});
    return d;
  });
  const reloaded = new SettingsStore(db); await reloaded.load();
  const bodies=[];
  for (const profile of reloaded.get().api.profiles.filter(p=>p.model==='test')) {
    await chatCompletionTurn({profile,responseFormatJson:true,messages:[{role:'user',content:'test'}],
      fetchImpl: async (url, init) => {bodies.push(JSON.parse(init.body));return new Response(JSON.stringify({choices:[{message:{content:'{}'}}]}));}});
  }
  assert.equal(bodies.length,2);
  assert.equal('response_format' in bodies[0],false);
  assert.deepEqual(bodies[1].response_format,{type:'json_object'});
});
