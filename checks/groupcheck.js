import {mkdtemp,mkdir,writeFile,readFile,rm,rename} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {build} from '../release/bundle.js';
import {startChromium} from './browser.js';
import {startVenue} from '../schedule/http.js';
import {observeTasks,readPageMetrics} from './metrics.js';
import {makeGroupSmall,makeGroupLoad} from '../schedule/group-case.js';

function check(assertions,name,condition,detail) {
  const entry = {name,pass:Boolean(condition),detail:detail ?? null};
  assertions.push(entry);
  if (!condition) throw new Error('断言失败：' + name + (detail ? ' — ' + JSON.stringify(detail) : ''));
  return entry;
}

async function openPage(browser,server,{desk=false,cpu=1,downloads=false}={}) {
  const context = await browser.newContext({
    viewport:{width:1280,height:900},serviceWorkers:'block',acceptDownloads:downloads,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  page.on('response',response => {
    // 团体人数超限的导出 422 是工况内的预期核对，由调用方单独断言。
    if (response.status() >= 400 && !(response.status() === 422 && response.url().includes('/api/calendar'))) {
      errors.push(response.status() + ' ' + response.url());
    }
  });
  const requests = [];
  page.on('request',request => {
    const url = new URL(request.url());
    requests.push({method:request.method(),path:url.pathname});
  });
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  if (cpu > 1) await session.send('Emulation.setCPUThrottlingRate',{rate:cpu});
  await page.addInitScript(observeTasks);
  const response = await page.goto(server.url + (desk ? '/desk' : '/'),{waitUntil:'domcontentloaded'});
  if (response.status() !== 200) throw new Error('初始页面状态 ' + response.status());
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  await page.waitForFunction(() => document.body.dataset.live === 'online');
  return {context,page,errors,requests};
}

async function collectMetrics(page) {
  const raw = await page.evaluate(readPageMetrics);
  const longWork = raw.longWork ?? [];
  const blockingMs = longWork.reduce((sum,item) => sum + Math.max(0,item.duration - 50),0);
  const groupMarks = raw.marks.filter(mark => mark.name.startsWith('group-run'));
  const begin = groupMarks.filter(m => m.name === 'group-run-begin').at(-1)?.time;
  const end = groupMarks.filter(m => m.name === 'group-run-end').at(-1)?.time;
  const ready = groupMarks.filter(m => m.name === 'group-run-ready').at(-1)?.time;
  return {
    longTaskCount:longWork.length,
    blockingMs:Math.round(blockingMs*100)/100,
    maxLongTaskMs: longWork.length ? Math.round(Math.max(...longWork.map(item => item.duration))*100)/100 : 0,
    engineMarkMs: begin !== undefined && end !== undefined ? Math.round((end-begin)*100)/100 : null,
    renderMarkMs: begin !== undefined && ready !== undefined ? Math.round((ready-begin)*100)/100 : null,
    longWork:longWork.map(item => ({start:Math.round(item.start*100)/100,duration:Math.round(item.duration*100)/100})),
  };
}

function summarizeRequests(requests) {
  const byPath = new Map();
  for (const request of requests) {
    const key = request.method + ' ' + request.path;
    byPath.set(key,(byPath.get(key) ?? 0) + 1);
  }
  return {
    total:requests.length,
    programGets:requests.filter(r => r.method === 'GET' && r.path === '/api/program').length,
    byPath:Object.fromEntries([...byPath].sort()),
  };
}

async function lockAnchorsAndOpen(page) {
  await page.locator('[data-session="opening"] [data-lock]').click();
  await page.locator('[data-session="hands"] [data-lock]').click();
  await page.locator('#plan-open').click();
  await page.locator('#group-size').waitFor();
}

async function generate(page) {
  const started = Date.now();
  await page.locator('#recommend-run').click();
  await page.locator('#recommendations[data-ready="true"]').waitFor();
  return Date.now() - started;
}

async function readAdvice(page) {
  return page.evaluate(() => {
    const qa = selector => [...document.querySelectorAll(selector)];
    const advice = document.querySelector('#recommendations');
    const reasons = {};
    for (const card of qa('[data-candidate]')) {
      reasons[card.dataset.candidate] = [...card.querySelectorAll('[data-reason-code]')]
        .map(node => ({code:node.dataset.reasonCode,text:node.textContent.trim()}));
    }
    return {
      ready:advice?.dataset.ready ?? null,
      stale:advice?.dataset.stale ?? null,
      version:advice?.dataset.version ?? null,
      candidateCount:Number(advice?.dataset.candidates ?? 0),
      proposalCount:Number(advice?.dataset.proposals ?? 0),
      lockList:qa('#locked-list [data-locked-session]').map(node => node.dataset.lockedSession),
      comboKeys:qa('[data-accept-combo]').map(button => button.dataset.acceptCombo),
      morningKeys:qa('[data-gap="1"] [data-accept-combo]').map(button => button.dataset.acceptCombo),
      reasons,
      candidateCountDom:qa('[data-candidate]').length,
      comboCardCount:qa('.combo-card').length,
    };
  });
}

async function acceptAndConfirm(page,key) {
  await page.locator('[data-accept-combo="' + key + '"]').first().click();
  await page.locator('#accept-confirm:not([hidden])').waitFor();
  const confirm = await page.evaluate(() => ({
    ok:document.querySelector('#accept-confirm')?.dataset.ok ?? null,
    stops:[...document.querySelectorAll('#accept-confirm [data-confirm-stop]')].map(item => ({
      id:item.dataset.confirmStop,locked:item.dataset.locked,text:item.textContent.trim(),
    })),
    note:document.querySelector('#accept-confirm .confirm-note')?.textContent ?? '',
  }));
  await page.locator('#confirm-accept').click();
  await page.locator('#itinerary[data-possible="true"]').waitFor();
  const stops = await page.locator('#itinerary [data-stop]').evaluateAll(items =>
    items.map(item => ({id:item.dataset.stop,locked:item.dataset.locked,text:item.textContent.trim()})));
  return {confirm,stops};
}

async function runSmallCase(browser,directory,server) {
  const assertions = [];
  const record = {name:'small',schedule:'baseline-9',rows:server.board.snapshot().rows.length,candidates:0,assertions};
  let guest,desk;
  try {
    guest = await openPage(browser,server,{downloads:true});
    const {page} = guest;
    await lockAnchorsAndOpen(page);
    await page.locator('#group-size').fill('48');
    await page.locator('#step-free').check();
    record.firstGenerateWaitMs = await generate(page);
    const advice = await readAdvice(page);
    record.advice = advice;
    check(assertions,'锁定项为 opening 与 hands',JSON.stringify(advice.lockList)===JSON.stringify(['opening','hands']),advice.lockList);
    check(assertions,'上午间隙推荐 theory（人数/路线均可行）',advice.morningKeys.includes('theory'),advice.morningKeys);
    check(assertions,'cap 45 的 curator 不作为可接受组合',!advice.morningKeys.includes('curator'),advice.morningKeys);
    check(assertions,'与 hands 时间冲突的 tools 不作为组合',!advice.morningKeys.includes('tools'),advice.morningKeys);
    const curatorReasons = advice.reasons.curator ?? [];
    check(assertions,'curator 给出人数上限原因（48>45）',
      curatorReasons.some(r => r.code==='capacity' && /45/.test(r.text)),curatorReasons);
    const toolsReasons = advice.reasons.tools ?? [];
    check(assertions,'tools 给出重叠/步行冲突原因',
      toolsReasons.some(r => r.code==='overlap' || r.code==='travel'),toolsReasons);
    const workshopReasons = advice.reasons.workshop ?? [];
    check(assertions,'workshop 给出台阶原因',workshopReasons.some(r => r.code==='stairs'),workshopReasons);
    check(assertions,'候选原因列表覆盖全部 7 个非锁定场次',advice.candidateCountDom===7,advice.candidateCountDom);
    record.metricsV1 = await collectMetrics(page);

    // 场务在建议生成后通过真实 /desk 改期 hands 到 11:40–13:05。
    desk = await openPage(browser,server,{desk:true});
    const dpage = desk.page;
    await dpage.locator('#dispatch-open').click();
    await dpage.locator('#dispatch-session').selectOption('hands');
    await dpage.locator('#dispatch-start').fill('11:40');
    await dpage.locator('#dispatch-end').fill('13:05');
    await dpage.locator('#dispatch-reason').fill('实操竞赛顺延，为庭院演示留出衔接');
    await dpage.locator('#dispatch-submit').click();
    await dpage.locator('#dispatch-result[data-published="2"]').waitFor();
    record.deskErrors = desk.errors;
    check(assertions,'场务改期发布无页面错误',desk.errors.length===0,desk.errors);

    await page.locator('#program-updates[data-version="2"]').waitFor();
    await page.locator('#recommendations[data-stale="true"]').waitFor();
    check(assertions,'建议快照被标记为陈旧但未被移除',
      (await page.locator('#recommendations').getAttribute('data-stale'))==='true');

    // 接受旧建议 theory 时必须经过整趟重新确认。
    const accepted = await acceptAndConfirm(page,'theory');
    record.staleConfirm = accepted.confirm;
    check(assertions,'重新确认面板按最新版本核对且整趟可行',accepted.confirm.ok==='true',accepted.confirm);
    check(assertions,'确认面板保留两个锁定项',
      JSON.stringify(accepted.confirm.stops.filter(s => s.locked==='true').map(s=>s.id).sort())===
        JSON.stringify(['hands','opening']),
      accepted.confirm.stops);
    check(assertions,'确认面板显示 hands 新时间 11:40–13:05',
      accepted.confirm.stops.some(s => s.id==='hands' && /11:40–13:05/.test(s.text)),accepted.confirm.stops);
    check(assertions,'接受后实际顺序为 opening→theory→hands',
      JSON.stringify(accepted.stops.map(s=>s.id))===JSON.stringify(['opening','theory','hands']),accepted.stops);
    check(assertions,'接受后锁定标记仍在 opening/hands',
      accepted.stops.find(s=>s.id==='opening')?.locked==='true' &&
      accepted.stops.find(s=>s.id==='hands')?.locked==='true' &&
      accepted.stops.find(s=>s.id==='theory')?.locked==='false',accepted.stops);
    check(assertions,'hands 已显示改期后的时间',
      accepted.stops.some(s => s.id==='hands' && /11:40–13:05/.test(s.text)),accepted.stops);

    // 按最新赛程重新生成：改期后 tools 成为可插入的演示候选。
    record.regenWaitMs = await generate(page);
    const adviceV2 = await readAdvice(page);
    record.adviceV2 = adviceV2;
    check(assertions,'重新生成后 tools 进入上午可接受组合',adviceV2.morningKeys.includes('tools'),adviceV2.morningKeys);
    check(assertions,'不会把 theory 与 tools 作为同一条组合（无台阶下衔接不足）',
      !adviceV2.comboKeys.some(key => key.split('+').includes('theory') && key.split('+').includes('tools')),
      adviceV2.comboKeys);
    check(assertions,'重新生成后陈旧标记清除',adviceV2.stale==='false',adviceV2.stale);

    // 原入口导出：下载 ICS，服务端再次核对版本/人数/路线。
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#calendar-export').click();
    const download = await downloadPromise;
    check(assertions,'导出文件名沿用原入口',download.suggestedFilename()==='festival-2026-11-22.ics',
      download.suggestedFilename());
    const ics = await readFile(await download.path(),'utf8');
    record.icsEvents = (ics.match(/BEGIN:VEVENT/g) ?? []).length;
    check(assertions,'ICS 含 3 个已接受场次',record.icsEvents===3,record.icsEvents);
    check(assertions,'ICS 序列为最新版本 2',/SEQUENCE:2/.test(ics));
    check(assertions,'ICS 含改期后的 hands 时刻 03:40Z',/DTSTART:20261122T034000Z/.test(ics));

    // 导出前人数核对：140 人超过 opening/hands 的 130 上限，按钮禁用且服务端 422。
    await page.locator('#group-size').fill('140');
    await page.waitForFunction(() => document.querySelector('#calendar-export')?.disabled === true);
    const denied = await page.evaluate(async () => {
      const response = await fetch('/api/calendar',{method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({version:2,ids:['opening','theory','hands'],stepFree:true,party:140})});
      return {status:response.status,body:await response.json()};
    });
    check(assertions,'超人数导出被服务端拒绝 422 并说明上限',
      denied.status===422 && /上限/.test(denied.body.error ?? ''),denied);

    // 重复试选/接受阶段的请求快照：此时观众页仍只有首屏那一次 /api/program。
    record.requests = summarizeRequests(guest.requests);
    check(assertions,'观众页仅首屏请求一次完整赛程（重复试选不重下）',
      record.requests.programGets===1,record.requests);

    // 刷新标签页：锁定承诺与团体条件从会话存储恢复，场次固定不丢。
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    await page.waitForFunction(() => document.body.dataset.live === 'online');
    await page.locator('#plan-open').click();
    await page.locator('#group-size').waitFor();
    const restored = await page.evaluate(() => ({
      locks:[...document.querySelectorAll('#locked-list [data-locked-session]')].map(node => node.dataset.lockedSession),
      party:document.querySelector('#group-size')?.value ?? null,
      stops:[...document.querySelectorAll('#itinerary [data-stop]')].map(node => node.dataset.stop),
      version:document.body.dataset.version,
    }));
    record.reload = restored;
    check(assertions,'刷新后锁定项与团体人数仍保留（承诺已固定）',
      JSON.stringify(restored.locks)===JSON.stringify(['opening','hands']) && restored.party==='140',restored);
    check(assertions,'刷新后已接受组合仍在计划中且顺序正确',
      JSON.stringify(restored.stops)===JSON.stringify(['opening','theory','hands']) && restored.version==='2',restored);

    record.metrics = await collectMetrics(page);
    record.requestsAfterReload = summarizeRequests(guest.requests);
    record.guestErrors = guest.errors;
    check(assertions,'观众页全程无页面/HTTP 错误',guest.errors.length===0,guest.errors);
    return record;
  } finally {
    try { if (guest) await guest.context.close(); } finally { if (desk) await desk.context.close(); await server.stop(); }
  }
}

async function runLoadCase(browser,directory,server,spec) {
  const assertions = [];
  const record = {name:'same-window-load',schedule:'synthetic-window',rows:server.board.snapshot().rows.length,
    candidates:spec.candidates,assertions,cpu:spec.cpu};
  let guest;
  try {
    guest = await openPage(browser,server,{cpu:spec.cpu ?? 4});
    const {page} = guest;
    await lockAnchorsAndOpen(page);
    await page.locator('#group-size').fill('48');
    await page.locator('#step-free').check();

    record.firstGenerateWaitMs = await generate(page);
    const advice = await readAdvice(page);
    record.advice = advice;
    check(assertions,'合成赛程行数 = 9 基线 + ' + spec.candidates,record.rows===9+spec.candidates,record.rows);
    check(assertions,'候选列表覆盖全部非锁定场次',advice.candidateCountDom===record.rows-2,
      advice.candidateCountDom);
    const windowKeys = Array.from({length:spec.candidates},(_,i)=>'window-demo-'+String(i+1).padStart(2,'0'));
    const missing = windowKeys.filter(key => !advice.comboKeys.includes(key));
    check(assertions,'同一时间窗的每个候选都给出独立可接受组合',missing.length===0,{missing:missing.slice(0,5)});
    check(assertions,'组合卡片数量与建议数一致且达到大规模工况',advice.comboCardCount===advice.proposalCount &&
      advice.comboCardCount>=spec.candidates,{cards:advice.comboCardCount,proposals:advice.proposalCount});
    record.metricsFirst = await collectMetrics(page);

    // 重复试选：反复改人数/出行条件并重新生成，以及在节目列表反复加入/移出。
    const trials = [
      async () => { await page.locator('#group-size').fill('40'); record.trialWait40 = await generate(page); },
      async () => { await page.locator('#group-size').fill('60'); record.trialWait60 = await generate(page); },
      async () => { await page.locator('#step-free').uncheck(); record.trialWaitNoStep = await generate(page); },
      async () => { await page.locator('#step-free').check(); await page.locator('#group-size').fill('48'); record.trialWaitBack = await generate(page); },
    ];
    for (const trial of trials) await trial();
    await page.locator('[data-pick="window-demo-03"]').click();
    await page.locator('[data-pick="window-demo-03"]').click();
    await page.locator('[data-pick="curator"]').click();
    await page.locator('[data-pick="curator"]').click();
    const adviceAfterTrials = await readAdvice(page);
    record.adviceAfterTrials = {proposalCount:adviceAfterTrials.proposalCount,stale:adviceAfterTrials.stale};
    record.metrics = await collectMetrics(page);
    record.requests = summarizeRequests(guest.requests);
    check(assertions,'多轮重复试选后观众页仍只请求一次 /api/program',
      record.requests.programGets===1,record.requests);
    check(assertions,'试选期间无页面错误',guest.errors.length===0,guest.errors);

    // 真实选择并接受一个同窗候选组合，核对推荐组合与锁定保留。
    const accepted = await acceptAndConfirm(page,'window-demo-01');
    record.accepted = accepted;
    check(assertions,'大规模建议确认面板整趟可行',accepted.confirm.ok==='true',accepted.confirm);
    check(assertions,'接受后顺序含 window-demo-01 且两个锁定项保留',
      JSON.stringify(accepted.stops.map(s=>s.id))===
        JSON.stringify(['opening','window-demo-01','hands']) &&
      JSON.stringify(accepted.stops.filter(s=>s.locked==='true').map(s=>s.id).sort())===
        JSON.stringify(['hands','opening']),
      accepted.stops);
    record.requestsAfterAccept = summarizeRequests(guest.requests);
    check(assertions,'接受建议不触发完整赛程下载',record.requestsAfterAccept.programGets===1,
      record.requestsAfterAccept);
    record.guestErrors = guest.errors;
    return record;
  } finally {
    try { if (guest) await guest.context.close(); } finally { await server.stop(); }
  }
}

function renderSummary(report) {
  const lines = ['团体补选 Chromium 采集 ' + report.at,'构建 ' + report.build.mode + ' ' + report.build.id,
    '总体 ' + (report.pass ? 'PASS' : 'FAIL')];
  for (const c of report.cases) {
    const passed = c.assertions.filter(a=>a.pass).length;
    lines.push('', '[' + c.name + '] 行数=' + c.rows + ' 断言=' + passed + '/' + c.assertions.length);
    if (c.firstGenerateWaitMs !== undefined)
      lines.push('  首次生成操作等待(Playwright): ' + c.firstGenerateWaitMs + ' ms');
    if (c.regenWaitMs !== undefined) lines.push('  重新生成等待: ' + c.regenWaitMs + ' ms');
    const firstMetrics = c.metricsFirst ?? c.metricsV1;
    if (firstMetrics) lines.push('  首次生成主线程: 长任务 ' + firstMetrics.longTaskCount +
      ' 个, 阻塞合计 ' + firstMetrics.blockingMs + ' ms, 最长 ' + firstMetrics.maxLongTaskMs +
      ' ms, 引擎标记 ' + firstMetrics.engineMarkMs + ' ms, 含渲染 ' + firstMetrics.renderMarkMs + ' ms');
    if (c.metrics && c.name === 'same-window-load') lines.push('  多轮试选后主线程: 长任务 ' +
      c.metrics.longTaskCount + ' 个, 阻塞合计 ' + c.metrics.blockingMs + ' ms, 最长 ' +
      c.metrics.maxLongTaskMs + ' ms');
    if (c.reload) lines.push('  刷新恢复: 锁定 ' + JSON.stringify(c.reload.locks) +
      ' 团体人数=' + c.reload.party + ' 顺序=' + JSON.stringify(c.reload.stops) + ' 版本=' + c.reload.version);
    if (c.requests) lines.push('  观众请求(试选阶段): ' + c.requests.total + ' 条, /api/program ' +
      c.requests.programGets + ' 次; ' + JSON.stringify(c.requests.byPath));
    if (c.requestsAfterReload) lines.push('  刷新后累计 /api/program ' +
      c.requestsAfterReload.programGets + ' 次（刷新首屏正常重新加载）');
    for (const a of c.assertions) lines.push('  ' + (a.pass ? 'PASS ' : 'FAIL ') + a.name);
  }
  return lines.join('\n') + '\n';
}

export async function runGroupChecks({output='reports',candidates=40}={}) {
  const home = await mkdtemp(path.join(os.tmpdir(),'festival-group-check-'));
  let browser;
  try {
    const directory = path.join(home,'split');
    const manifest = await build(directory,'split');
    browser = await startChromium();
    const smallServer = await startVenue(directory,{rows:makeGroupSmall()});
    const small = await runSmallCase(browser,directory,smallServer);
    const loadServer = await startVenue(directory,{rows:makeGroupLoad({candidates})});
    const load = await runLoadCase(browser,directory,loadServer,{candidates,cpu:4});
    const report = {
      schema:'group-check/1',at:new Date().toISOString(),
      build:{id:manifest.id,mode:manifest.mode},
      pass:[small,load].every(c => c.assertions.every(a=>a.pass) &&
        (c.guestErrors ?? []).length===0 && !(c.deskErrors?.length)),
      cases:[small,load],
    };
    await mkdir(output,{recursive:true});
    const temp = await mkdtemp(path.join(output,'.festival-group-'));
    const destination = path.join(output,'group-' + randomUUID());
    await writeFile(path.join(temp,'report.json'),JSON.stringify(report,null,2) + '\n');
    await writeFile(path.join(temp,'summary.txt'),renderSummary(report));
    await rename(temp,destination);
    return {report,directory:destination,summary:renderSummary(report)};
  } finally {
    try { if (browser) await browser.close(); } finally { await rm(home,{recursive:true,force:true}); }
  }
}

// 供测试回读校验。
export async function readGroupReport(directory) {
  return JSON.parse(await readFile(path.join(directory,'report.json'),'utf8'));
}
