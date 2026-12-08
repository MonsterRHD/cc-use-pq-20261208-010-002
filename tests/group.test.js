import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makeProgram} from '../schedule/program.js';
import {createBoard} from '../schedule/board.js';
import {calendar} from '../schedule/calendar.js';
import {recommend,groupCheck,normalizeParty,restoreGroup,capacityFailures} from '../schedule/group.js';
import {makeGroupLoad} from '../schedule/group-case.js';
import {createState} from '../site/state.js';

const base = makeProgram();

function morningGap(model) {
  return model.gaps.find(g => g.before?.id === 'opening' && g.after?.id === 'hands');
}

test('团体人数规范化与持久化容错',()=>{
  assert.equal(normalizeParty(null),null);
  assert.equal(normalizeParty(''),null);
  assert.equal(normalizeParty('48'),48);
  assert.equal(normalizeParty(160),160);
  for (const bad of [0,-3,161,1.5,'abc','NaN']) assert.throws(()=>normalizeParty(bad),/团体人数/);
  assert.deepEqual(restoreGroup('{"party":48,"locked":["opening","hands","opening"]}'),
    {party:48,locked:['opening','hands']});
  assert.deepEqual(restoreGroup('{"party":999,"locked":["opening"]}'),{party:null,locked:[]});
  assert.deepEqual(restoreGroup('corrupt'),{party:null,locked:[]});
  assert.deepEqual(restoreGroup(null),{party:null,locked:[]});
});

test('少量赛程：人数上限、台阶与整段衔接共同决定补选建议',()=>{
  const model = recommend(base,{locked:['opening','hands'],party:48,stepFree:true});
  assert.equal(model.ready,true);
  assert.deepEqual(model.lockIssues,[]);
  const morning = morningGap(model);
  assert.deepEqual(morning.singles.map(p=>p.ids),[['theory']]);
  assert.deepEqual(morning.chains,[]);
  const curator = model.candidates.find(c=>c.id==='curator');
  assert.equal(curator.gapIndex,morning.index);
  assert.deepEqual(curator.reasons.map(r=>r.code),['capacity']);
  assert.match(curator.reasons[0].message,/48.*45/);
  const tools = model.candidates.find(c=>c.id==='tools');
  assert.deepEqual(tools.reasons.map(r=>r.code),['overlap']);
  assert.equal(tools.reasons[0].edge.join(':'),'tools:hands');
  const workshop = model.candidates.find(c=>c.id==='workshop');
  assert.ok(workshop.reasons.some(r=>r.code==='stairs'));
  assert.ok(workshop.reasons.some(r=>r.code==='capacity'));
  // 下午间隙仍给出可参加的收尾场次与一条连排组合。
  const after = model.gaps.find(g => g.before?.id === 'hands' && g.after === null);
  assert.deepEqual(after.singles.map(p=>p.key).sort(),['closing','dialogue']);
  assert.deepEqual(after.chains.map(p=>p.key),['closing+dialogue']);
});

test('人数降到上限内且关闭无台阶后 curator 可单场插入，但 tools 仍与竞赛冲突',()=>{
  const model = recommend(base,{locked:['opening','hands'],party:40,stepFree:false});
  const morning = morningGap(model);
  assert.deepEqual(morning.singles.map(p=>p.key),['curator','theory']);
  assert.deepEqual(morning.chains,[]);
  const tools = model.candidates.find(c=>c.id==='tools');
  assert.deepEqual(tools.reasons.map(r=>r.code),['overlap']);
  assert.equal(tools.reasons[0].required,8);
});

test('场务改期后新出现的演示可插入；但两场候选一起仍接不上',()=>{
  const board = createBoard(base);
  board.apply({version:1,id:'hands',start:700,end:785,reason:'竞赛顺延'});
  const rows = board.snapshot().rows;
  const model = recommend(rows,{locked:['opening','hands'],party:48,stepFree:true});
  const morning = morningGap(model);
  assert.deepEqual(morning.singles.map(p=>p.key),['theory','tools']);
  assert.deepEqual(morning.chains,[]);
  const tools = model.candidates.find(c=>c.id==='tools');
  assert.deepEqual(tools.reasons,[]);
  const together = groupCheck(rows,{ids:['opening','theory','tools','hands'],stepFree:true,party:48});
  assert.equal(together.possible,false);
  assert.equal(together.groupPossible,false);
  assert.deepEqual(together.failures,[{id:'tools',previous:'theory',code:'travel',gap:10,required:12}]);
  // 单独接受 tools 则整趟可行。
  const soloTools = groupCheck(rows,{ids:['opening','tools','hands'],stepFree:true,party:48});
  assert.equal(soloTools.groupPossible,true);
});

test('已锁定承诺本身超上限或被取消时明确阻断建议',()=>{
  const over = recommend(base,{locked:['opening','curator'],party:48,stepFree:true});
  assert.equal(over.lockCheck.groupPossible,false);
  assert.ok(over.lockIssues.some(i=>i.code==='capacity' && i.id==='curator' && i.limit===45));
  const board = createBoard(base);
  board.apply({version:1,id:'opening',state:'cancelled',reason:'设备中断'});
  const cancelled = recommend(board.snapshot().rows,{locked:['opening','hands'],party:10,stepFree:false});
  assert.ok(cancelled.lockIssues.some(i=>i.code==='cancelled' && i.id==='opening'));
  assert.equal(cancelled.lockCheck.possible,false);
});

test('合成同时间窗赛程：全部候选建议都通过权威整趟复核',()=>{
  const rows = makeGroupLoad({candidates:40});
  assert.equal(rows.length,49);
  const model = recommend(rows,{locked:['opening','hands'],party:48,stepFree:true});
  assert.equal(model.counts.candidates,47);
  const windowKeys = Array.from({length:40},(_,i)=>'window-demo-'+String(i+1).padStart(2,'0'));
  for (const key of windowKeys) assert.ok(model.proposals.some(p=>p.key===key),'缺少同窗候选 '+key);
  for (const proposal of model.proposals) {
    const check = groupCheck(rows,{ids:['opening','hands',...proposal.ids],stepFree:true,party:48});
    assert.equal(check.groupPossible,true,'建议不可行 '+proposal.key);
  }
  // 同窗口候选彼此重叠，不应产生把两个 window-demo 串起来的组合。
  assert.ok(!model.gaps.some(g=>g.chains.some(c=>c.ids.some(id=>id.startsWith('window-demo')))));
});

test('人数上限核对不预留席位且覆盖全部计划场次',()=>{
  assert.deepEqual(capacityFailures(base,['opening','curator'],48).map(i=>[i.id,i.code,i.limit]),
    [['curator','capacity',45]]);
  const check = groupCheck(base,{ids:['opening','curator'],stepFree:false,party:40});
  assert.equal(check.groupPossible,true);
  assert.equal(check.capacity.length,0);
  const over = groupCheck(base,{ids:['opening','curator'],stepFree:false,party:48});
  assert.equal(over.groupPossible,false);
  assert.equal(over.capacity[0].code,'capacity');
  assert.match(over.capacity[0].message,/不会自动预留席位/);
});

test('日历导出在服务端再次核对团体人数',()=>{
  const snapshot = {day:'2026-11-22',version:1,rows:base};
  assert.doesNotThrow(()=>calendar(snapshot,{version:1,ids:['opening','curator'],stepFree:false,party:40}));
  assert.throws(()=>calendar(snapshot,{version:1,ids:['opening','curator'],stepFree:false,party:48}),
    /超过「交流展导览」接待上限 45/);
  assert.throws(()=>calendar(snapshot,{version:1,ids:['opening','curator'],stepFree:false,party:'many'}),
    {status:400});
  // 旧入口不带 party 时保持个人计划行为。
  const ics = calendar(snapshot,{version:1,ids:['opening','curator'],stepFree:false});
  assert.equal((ics.match(/BEGIN:VEVENT/g)||[]).length,2);
});

test('状态层锁定、接受建议与持久化保留锁定项',()=>{
  const state = createState({day:'2026-11-22',version:1,rows:base},
    '{"ids":["opening","hands"],"stepFree":true}',
    '{"party":48,"locked":["opening","hands"]}');
  assert.deepEqual(state.get().locked,['opening','hands']);
  assert.equal(state.get().party,48);
  assert.equal(state.lock('theory'),true);
  assert.deepEqual(state.get().locked,['opening','hands','theory']);
  assert.equal(state.unlock('theory'),true);
  assert.deepEqual(state.get().locked,['opening','hands']);
  // 接受建议把可选场次替换为组合，锁定项原样保留。
  assert.equal(state.acceptProposal(['theory']),true);
  assert.deepEqual(state.get().ids,['opening','hands','theory']);
  assert.deepEqual(state.get().locked,['opening','hands']);
  assert.equal(state.groupCheck().groupPossible,true);
  const restoredGroup = JSON.parse(state.saveGroup());
  assert.deepEqual(restoredGroup,{party:48,locked:['opening','hands']});
  // 从计划移除锁定场次会同步解除锁定（显式调整）。
  assert.equal(state.choose('opening'),true);
  assert.deepEqual(state.get().locked,['hands']);
  assert.deepEqual(state.get().ids,['hands','theory']);
  // 赛程更新不触碰锁定集合。
  const board = createBoard(base);
  const event = board.apply({version:1,id:'hands',start:700,end:785,reason:'顺延'});
  assert.equal(state.receive(event),'accepted');
  assert.deepEqual(state.get().locked,['hands']);
  assert.equal(state.get().rows.find(r=>r.id==='hands').start,700);
});
