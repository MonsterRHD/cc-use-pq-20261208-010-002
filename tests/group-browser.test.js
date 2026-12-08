import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runGroupChecks,readGroupReport} from '../checks/groupcheck.js';

let folder,run,report;

before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(),'festival-group-test-'));
  run = await runGroupChecks({output:folder,candidates:40});
  report = run.report;
});

after(async () => {
  await rm(folder,{recursive:true,force:true});
});

test('少量赛程：真实 Chromium 锁定、生成建议、陈旧重新确认并按原入口导出',()=>{
  assert.equal(report.pass,true,JSON.stringify(report.cases.flatMap(c=>c.assertions.filter(a=>!a.pass)),null,2));
  const small = report.cases.find(c=>c.name==='small');
  assert.ok(small,'缺少少量赛程工况');
  assert.ok(small.assertions.every(a=>a.pass),small.assertions.filter(a=>!a.pass).map(a=>a.name));
  assert.deepEqual(small.advice.lockList,['opening','hands']);
  assert.deepEqual(small.advice.morningKeys,['theory']);
  assert.equal(small.advice.reasons.curator.some(r=>r.code==='capacity'),true);
  assert.equal(small.advice.reasons.tools.some(r=>r.code==='overlap'),true);
  assert.equal(small.advice.reasons.workshop.some(r=>r.code==='stairs'),true);
  assert.deepEqual(small.staleConfirm.stops.map(s=>s.id),['opening','theory','hands']);
  assert.deepEqual(small.icsEvents,3);
  assert.equal(small.requests.programGets,1,'重复试选/接受不得重下完整赛程');
  assert.equal(small.guestErrors.length,0);
});

test('大规模同时间窗合成赛程：40 个候选均被选择并接受，锁定项保留且采集到等待/主线程/请求',()=>{
  const load = report.cases.find(c=>c.name==='same-window-load');
  assert.ok(load,'缺少大规模工况');
  assert.ok(load.assertions.every(a=>a.pass),load.assertions.filter(a=>!a.pass).map(a=>a.name));
  assert.equal(load.rows,49);
  assert.equal(load.advice.comboCardCount,load.advice.proposalCount);
  assert.ok(load.advice.comboCardCount>=40,'组合卡片数 '+load.advice.comboCardCount);
  for (let i=1;i<=40;i++) {
    const key = 'window-demo-' + String(i).padStart(2,'0');
    assert.ok(load.advice.comboKeys.includes(key),key);
  }
  assert.deepEqual(load.accepted.stops.map(s=>s.id),['opening','window-demo-01','hands']);
  assert.deepEqual(load.accepted.stops.filter(s=>s.locked==='true').map(s=>s.id).sort(),['hands','opening']);
  assert.equal(load.requests.programGets,1);
  assert.equal(load.requestsAfterAccept.programGets,1);
  assert.ok(load.firstGenerateWaitMs>0);
  assert.ok(typeof load.metricsFirst.blockingMs==='number');
  assert.ok(load.metricsFirst.engineMarkMs!==null);
  assert.ok(load.metrics.renderMarkMs!==null);
  assert.ok(load.requests.byPath['GET /api/program']===1);
  assert.equal(load.guestErrors.length,0);
});

test('采集报告可回读且包含原始测量',async()=>{
  const stored = await readGroupReport(run.directory);
  assert.deepEqual(stored,report);
  const summary = await readFile(path.join(run.directory,'summary.txt'),'utf8');
  assert.match(summary,/same-window-load/);
  assert.match(summary,/主线程/);
  assert.match(summary,/\/api\/program/);
});
