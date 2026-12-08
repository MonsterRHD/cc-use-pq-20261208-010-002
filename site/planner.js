import {clock,findStage,kinds} from '../schedule/program.js';
import {node,button} from './dom.js';
import {attachExport} from './export.js';
import {recommend} from '../schedule/group.js';
import {groupCheck} from '../schedule/group-party.js';

const descriptions = {
  cancelled:'这个场次已经取消', missing:'场次不再刊登', stairs:'场馆有台阶',
  overlap:'开始前上一场尚未结束', travel:'两场之间来不及步行', capacity:'超过团体接待上限',
};

function issueText(issue,rows) {
  if (issue.message) return issue.message;
  const name = rows.find(row => row.id === issue.id)?.title ?? issue.id;
  return name + ' · ' + (descriptions[issue.code] ?? issue.code);
}

export function mount(element,state) {
  const initial = state.get();

  const partyInput = node('input','',{id:'group-size',type:'number',min:'1',max:'160',step:'1',
    inputmode:'numeric',placeholder:'如 48',autocomplete:'off'});
  if (initial.party) partyInput.value = String(initial.party);
  const accessibility = node('input','',{id:'step-free',type:'checkbox'});
  accessibility.checked = initial.stepFree;
  const run = button('生成补选建议','recommend-run');
  const conditions = node('div','',{id:'group-conditions'});
  conditions.append(
    labelledInline('团体人数（人）',partyInput),
    labelledInline('出行条件',accessibility),
    run,
  );
  conditions.append(node('p','人数只用于核对各场次面向团体的接待上限，系统不会代全团预留席位。',
    {class:'condition-note'}));

  const lockedBox = node('div','',{id:'locked-list'});
  const result = node('section','',{id:'itinerary','aria-live':'polite'});
  const advice = node('section','',{id:'recommendations','aria-live':'polite'});
  const adviceStatus = node('p','',{id:'recommend-status',role:'status'});
  const confirmBox = node('section','',{id:'accept-confirm',hidden:true,'aria-live':'assertive'});
  element.replaceChildren(node('h2','我的观赛计划'),conditions,lockedBox,result,advice,adviceStatus,confirmBox);

  // suggestion 是“生成时刻”的建议快照；赛程/条件变化只标记陈旧，
  // 接受时一律按最新状态重新核对整趟计划。
  let suggestion = null;
  let pending = null;

  function labelledInline(text,input) {
    const label = node('label','');
    label.append(node('span',text));
    label.append(input);
    return label;
  }

  function readParty() {
    const raw = partyInput.value.trim();
    if (raw === '') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 160) throw new Error('团体人数需为 1–160 的整数');
    return n;
  }

  function renderLocks() {
    const current = state.get();
    lockedBox.replaceChildren();
    lockedBox.append(node('h3','已锁定必到场次（' + current.locked.length + '）'));
    if (!current.locked.length) {
      lockedBox.append(node('p','还没有锁定的承诺场次。可在上方节目卡片点“锁定必到”，把开场、竞赛等已答应的场次固定下来。',
        {class:'hint'}));
      return;
    }
    const list = node('ol',{class:'locked-items'});
    for (const id of current.locked) {
      const row = current.rows.find(item => item.id === id);
      const item = node('li','',{'data-locked-session':id});
      if (row) {
        const line = node('span','',{class:'locked-line'});
        line.append(document.createTextNode(clock(row.start) + '–' + clock(row.end) + ' ' +
          row.title + ' · ' + findStage(row.stage).name + ' · 接待上限 ' + row.size + ' 人'));
        item.append(line);
        if (current.party) {
          const fit = current.party <= row.size;
          item.append(node('span',(fit ? '团体 ' + current.party + ' 人可容纳' :
            '团体 ' + current.party + ' 人超过上限 ' + row.size + ' 人'),
            {class:fit ? 'tag ok' : 'tag bad','data-capacity-for':id}));
        }
      } else {
        item.append(node('span',id + ' · 场次已不在当前赛程中',{class:'tag bad'}));
      }
      const unlock = node('button','解除锁定',{type:'button',class:'unlock-button','data-unlock':id});
      unlock.addEventListener('click',() => state.unlock(id));
      item.append(unlock);
      list.append(item);
    }
    lockedBox.append(list);
  }

  function issueEntry(issue,rows,withAction=true) {
    const entry = node('li',issueText(issue,rows),{'data-issue':issue.code});
    if (issue.required !== undefined && issue.gap !== undefined) {
      entry.append(node('p','预留 ' + issue.gap + ' 分钟，步行需 ' + issue.required + ' 分钟',{class:'issue-detail'}));
    }
    if (withAction) {
      const locked = state.get().locked.includes(issue.id);
      const action = button(locked ? '解除承诺并移出' : '移出计划');
      action.addEventListener('click',() => {
        if (locked) state.remove(issue.id);
        else state.choose(issue.id);
      });
      entry.append(action);
    }
    return entry;
  }

  function renderItinerary() {
    const view = state.itinerary();
    const current = state.get();
    const group = state.groupCheck();
    result.dataset.possible = String(view.possible);
    result.dataset.groupPossible = String(group.groupPossible);
    result.dataset.selected = view.selected.length;
    result.dataset.party = current.party === null ? '' : String(current.party);
    const ordered = node('ol');
    for (const row of view.ordered) {
      const isLocked = current.locked.includes(row.id);
      const stop = node('li','',{'data-stop':row.id,'data-locked':String(isLocked)});
      stop.append(document.createTextNode(clock(row.start) + '–' + clock(row.end) + ' ' +
        row.title + ' · ' + findStage(row.stage).name));
      if (isLocked) stop.append(node('span','必到',{class:'lock-badge'}));
      ordered.append(stop);
    }
    const issues = node('ul',{class:'issue-list'});
    for (const issue of view.failures) issues.append(issueEntry(issue,current.rows));
    for (const issue of group.capacity) issues.append(issueEntry(issue,current.rows));
    const summary = !view.selected.length ? '请加入想参加的场次，或先锁定必到场次并生成补选建议。' :
      group.groupPossible ? '场次时间、步行间隔、无台阶条件与团体人数均允许依次参加。' :
      '计划存在冲突或团体人数超限，请调整。';
    result.replaceChildren(node('p',summary),ordered,issues);
  }

  function proposalCard(proposal,current) {
    const card = node('article','',{class:'combo-card','data-combo-key':proposal.key,
      'data-combo-ids':proposal.ids.join(' ')});
    card.append(node('h5',proposal.length > 1 ? '可连排组合 · ' + proposal.length + ' 场补选' : '单场补选'));
    const timeline = node('p',proposal.rows.map(row =>
      clock(row.start) + '–' + clock(row.end) + ' ' + row.title + '（' + findStage(row.stage).name + '）').join(' → '),
      {class:'combo-timeline'});
    card.append(timeline);
    for (const leg of proposal.legs) {
      const from = current.rows.find(row => row.id === leg.from);
      const to = current.rows.find(row => row.id === leg.to);
      if (leg.required === null) continue;
      card.append(node('p',(from?.title ?? leg.from) + ' → ' + (to?.title ?? leg.to) +
        '：间隔 ' + leg.gap + ' 分钟，步行需 ' + leg.required + ' 分钟，余量 ' + leg.slack + ' 分钟',
        {class:'leg-line'}));
    }
    card.append(node('p','接待上限：' + proposal.rows.map(row => row.title + ' ' + row.size + ' 人').join('；') +
      (current.party ? '；团体 ' + current.party + ' 人' : '（未填团体人数）'),{class:'cap-line'}));
    const accept = node('button','接受此组合',{type:'button',class:'accept-combo','data-accept-combo':proposal.key});
    card.append(accept);
    return card;
  }

  function candidateCard(cand) {
    const card = node('article','',{class:'candidate-card','data-candidate':cand.id,'data-state':cand.state});
    card.append(node('strong',cand.title));
    card.append(node('p',clock(cand.start) + '–' + clock(cand.end) + ' · ' +
      findStage(cand.stage).name + ' · ' + kinds[cand.kind] + ' · 接待上限 ' + cand.size + ' 人',
      {class:'slot-time'}));
    if (cand.soloGap !== null) {
      card.append(node('span','可补选（能与锁定场次依次参加）',{class:'tag ok'}));
      card.append(node('button','单独补选',{type:'button','data-accept-one':cand.id}));
    } else {
      const seen = new Set();
      for (const reason of cand.reasons) {
        const key = reason.code + '|' + (reason.edge?.join('-') ?? '') + '|' + (reason.limit ?? '');
        if (seen.has(key)) continue;
        seen.add(key);
        card.append(node('p',reason.message ?? descriptions[reason.code] ?? reason.code,
          {'data-reason-code':reason.code,class:'reason'}));
      }
      if (!seen.size) card.append(node('span','不在任何锁定间隙的可插入范围',{class:'tag bad'}));
    }
    return card;
  }

  function renderAdvice() {
    advice.replaceChildren();
    adviceStatus.textContent = '';
    if (!suggestion) {
      advice.dataset.ready = 'idle';
      delete advice.dataset.stale;
      advice.append(node('h3','补选建议'));
      advice.append(node('p','锁定必到场次、填写团体人数并勾选出行条件后，点击“生成补选建议”。' +
        '建议直接基于当前已加载赛程计算，反复试选不会重新下载完整赛程。',{class:'hint'}));
      return;
    }
    const model = suggestion.model;
    const current = state.get();
    const stale = suggestion.version !== current.version ||
      suggestion.party !== current.party || suggestion.stepFree !== current.stepFree;
    advice.dataset.ready = 'true';
    advice.dataset.stale = String(stale);
    advice.dataset.candidates = String(model.counts.candidates);
    advice.dataset.proposals = String(model.counts.proposals);
    advice.dataset.version = String(suggestion.version);
    advice.append(node('h3','补选建议（生成于赛程版本 ' + suggestion.version + '）'));
    if (stale) {
      const banner = node('div','',{id:'recommend-stale',class:'stale-banner',role:'status'});
      banner.append(node('p','赛程或团体条件已变化（当前版本 ' + current.version +
        '）。下列建议是此前生成的快照；接受前会按最新整趟计划重新确认，已锁定场次不会被静默移除。'));
      banner.append(node('button','按最新条件重新生成',{id:'recommend-refresh',type:'button'}));
      advice.append(banner);
    }
    if (model.lockIssues.length) {
      const blocked = node('div','',{id:'recommend-blocked',class:'conflict-box',role:'alert'});
      blocked.append(node('strong','已锁定的承诺场次本身不可行，暂不生成可接受组合，请先调整：'));
      const ul = node('ul');
      for (const issue of model.lockIssues) ul.append(issueEntry(issue,current.rows,false));
      blocked.append(ul);
      blocked.append(node('p','可在上方“我的观赛计划”中解除冲突锁定或移出场次，然后重新生成建议。',{class:'hint'}));
      advice.append(blocked);
      return;
    }
    let renderedBlocks = 0;
    for (const gap of model.gaps) {
      const proposals = [...gap.chains,...gap.singles];
      if (!proposals.length) continue;
      renderedBlocks++;
      const block = node('div','',{class:'gap-block','data-gap':String(gap.index)});
      block.append(node('h4','间隙 ' + (gap.index+1) + ' · ' + gap.label));
      for (const proposal of proposals) block.append(proposalCard(proposal,current));
      advice.append(block);
    }
    if (!model.counts.proposals) {
      advice.append(node('p','当前锁定安排下没有能容纳全团、且能按步行间隔依次参加的补选组合。' +
        '下方列出各候选被排除的具体原因；请调整锁定场次、团体人数或无台阶条件后重新生成。',
        {id:'recommend-empty',class:'conflict-box'}));
    }
    advice.append(node('h4','其他候选场次及原因（' + model.candidates.length + '）'));
    const list = node('div','',{id:'recommend-candidates',class:'candidate-list'});
    for (const cand of model.candidates) list.append(candidateCard(cand));
    advice.append(list);
    advice.dataset.blocks = String(renderedBlocks);
  }

  function renderConfirm() {
    if (!pending) { confirmBox.hidden = true; confirmBox.replaceChildren(); return; }
    const current = state.get();
    const ids = [...new Set([...current.locked,...pending.proposal.ids])];
    const check = groupCheck(current.rows,{ids,stepFree:current.stepFree,party:current.party});
    pending.check = check;
    confirmBox.hidden = false;
    confirmBox.replaceChildren();
    confirmBox.dataset.ok = String(check.groupPossible);
    confirmBox.append(node('h3','接受前重新确认整趟计划'));
    confirmBox.append(node('p',pending.basedVersion !== current.version
      ? '建议生成于版本 ' + pending.basedVersion + '，赛程已更新到版本 ' + current.version +
        '；以下按最新赛程、最新团体条件重新核对。'
      : '按当前赛程版本 ' + current.version + ' 与当前团体条件核对。',{class:'confirm-note'}));
    confirmBox.append(node('p','团体人数：' + (current.party === null ? '未填写（不核对人数上限）' : current.party + ' 人') +
      '；仅走无台阶路线：' + (current.stepFree ? '是' : '否')));
    const stops = node('ol',{class:'confirm-stops'});
    for (const row of check.ordered) {
      const isLocked = current.locked.includes(row.id);
      const item = node('li','',{'data-confirm-stop':row.id,'data-locked':String(isLocked)});
      item.append(document.createTextNode(clock(row.start) + '–' + clock(row.end) + ' ' +
        row.title + ' · ' + findStage(row.stage).name));
      if (isLocked) item.append(node('span','必到',{class:'lock-badge'}));
      if (current.party) {
        const fit = current.party <= row.size;
        item.append(node('span',current.party + '/' + row.size + (fit ? ' 人，上限内' : ' 人，超上限'),
          {class:fit ? 'tag ok' : 'tag bad'}));
      }
      stops.append(item);
    }
    confirmBox.append(stops);
    const issues = [...check.failures,...check.capacity];
    if (issues.length) {
      const ul = node('ul',{class:'issue-list'});
      for (const issue of issues) ul.append(issueEntry(issue,current.rows,false));
      confirmBox.append(ul);
      confirmBox.append(node('p','整趟计划仍有冲突，不能接受该建议。请返回调整锁定场次或团体条件。',{role:'alert'}));
      confirmBox.append(node('button','返回调整',{id:'confirm-adjust',type:'button'}));
    } else {
      confirmBox.append(node('p','时间衔接、步行（含无台阶）与团体人数上限全部核对通过；' +
        '已锁定的 ' + current.locked.length + ' 个必到场次全部保留。',{class:'ok'}));
      confirmBox.append(node('button','确认接受整趟计划',{id:'confirm-accept',type:'button'}));
      confirmBox.append(node('button','取消',{id:'confirm-cancel',type:'button'}));
    }
  }

  function requestAccept(proposal) {
    pending = {proposal,basedVersion:suggestion?.version ?? state.get().version};
    renderConfirm();
    confirmBox.scrollIntoView({block:'nearest',behavior:'smooth'});
  }

  function generate() {
    let party;
    try { party = readParty(); }
    catch (error) {
      suggestion = null;
      advice.dataset.ready = 'error';
      advice.replaceChildren(node('p',error.message,{role:'alert'}));
      return;
    }
    state.setParty(party);
    const current = state.get();
    performance.mark('group-run-begin');
    let model;
    try {
      model = recommend(current.rows,{locked:current.locked,party,stepFree:current.stepFree});
    } catch (error) {
      performance.mark('group-run-end');
      advice.dataset.ready = 'error';
      advice.replaceChildren(node('p',error.message,{role:'alert'}));
      return;
    }
    performance.mark('group-run-end');
    suggestion = {version:current.version,party,stepFree:current.stepFree,model};
    pending = null;
    confirmBox.hidden = true;
    renderAdvice();
    performance.mark('group-run-ready');
  }

  run.addEventListener('click',generate);
  accessibility.addEventListener('change',() => state.setStepFree(accessibility.checked));
  partyInput.addEventListener('input',() => {
    const raw = partyInput.value.trim();
    if (raw === '') { try { state.setParty(null); } catch { /* 清空即未填写 */ } return; }
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 160) {
      try { state.setParty(n); } catch { /* 输入过程中暂不合法，生成时再提示 */ }
    }
  });

  advice.addEventListener('click',event => {
    if (event.target.closest('#recommend-refresh')) { generate(); return; }
    const comboButton = event.target.closest('[data-accept-combo]');
    if (comboButton) {
      const proposal = suggestion?.model.proposals.find(p => p.key === comboButton.dataset.acceptCombo);
      if (proposal) requestAccept(proposal);
      return;
    }
    const oneButton = event.target.closest('[data-accept-one]');
    if (oneButton) {
      const proposal = suggestion?.model.proposals.find(p => p.key === oneButton.dataset.acceptOne);
      if (proposal) requestAccept(proposal);
    }
  });

  confirmBox.addEventListener('click',event => {
    if (event.target.closest('#confirm-cancel')) {
      pending = null;
      confirmBox.hidden = true;
      return;
    }
    if (event.target.closest('#confirm-adjust')) {
      pending = null;
      confirmBox.hidden = true;
      partyInput.focus();
      return;
    }
    if (event.target.closest('#confirm-accept')) {
      if (!pending) return;
      const current = state.get();
      const ids = [...new Set([...current.locked,...pending.proposal.ids])];
      const check = groupCheck(current.rows,{ids,stepFree:current.stepFree,party:current.party});
      if (!check.groupPossible) {
        pending = {...pending,check};
        renderConfirm();
        return;
      }
      const key = pending.proposal.key;
      const ok = state.acceptProposal(pending.proposal.ids);
      pending = null;
      confirmBox.hidden = true;
      if (ok) adviceStatus.textContent = '已接受组合「' + key + '」；锁定的必到场次已保留，可在上方计划与原导出入口导出。';
      else adviceStatus.textContent = '接受失败：计划场次数量超出上限，请调整。';
    }
  });

  const stopExport = attachExport(element,state);
  const unsubscribe = state.subscribe(() => { renderItinerary(); renderLocks(); renderAdvice(); });
  renderItinerary();
  renderLocks();
  renderAdvice();
  return () => { unsubscribe(); stopExport(); };
}
