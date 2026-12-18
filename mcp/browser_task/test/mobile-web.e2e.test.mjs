import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveSubprocessCommand, buildBaseEnv } from '../platform.mjs';

import { runMobileScenario } from '../benchmarks/mobile-web.mjs';

const mcp = fileURLToPath(new URL('../../', import.meta.url));
const provider = process.env.AAP_REVIEW_PROVIDER;
const output = process.env.AAP_MOBILE_OUTPUT || await mkdtemp(path.join(tmpdir(), 'aap-mobile-'));
test('Mobile Web through AAP Hub', {timeout:300000}, async t=>{
  const client=new Client({name:'aap-mobile-check',version:'1'});
  const entry=resolveSubprocessCommand(process.execPath,[path.join(mcp,'hub.mjs')],{bridge:path.join(mcp,'stdio.pyw')});
  t.after(async()=>{await client.close()});
  await client.connect(new StdioClientTransport({...entry,env:{...buildBaseEnv(),...process.env},cwd:mcp,stderr:'inherit'}));
  const cases=process.env.AAP_MOBILE_CASES?.split(',');
  const scenarios=['strict-point-policy','full-page','isolated','missing-meta'];
  if(provider) scenarios.push('paired','switch','scroll','isolated-agent','autonomous');
  for(const scenario of scenarios){
    if(!cases||cases.includes(scenario)) await t.test(scenario,{timeout:130000},()=>
      runMobileScenario({client,provider,output,scenario,hub:true}));
  }
});
