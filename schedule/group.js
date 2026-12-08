import {orderSessions, findStage} from './program.js';
import {walkingMinutes} from './itinerary.js';
import {normalizeParty,groupCheck} from './group-party.js';

// 轻量核对能力从团体推荐引擎中拆出，供首屏状态与导出复用，
// 推荐枚举只在打开计划/补选功能时进入 planner 懒加载块。
export {normalizeParty,restoreGroup,capacityFailures,groupCheck,PARTY_MAX} from './group-party.js';

// 单个补选组合最多串联的候选场次数（与随身计划 24 场上限保持同一量级）。
export const MAX_COMBO_FILLERS = 4;
// 每个间隙最多保留的多场组合数，单场候选全部保留。
export const MAX_CHAINS_PER_GAP = 24;
// 组合枚举的探索预算，保证合成大赛程下耗时有界。
export const ENUM_EXPAND_BUDGET = 20000;


function edgeIssue(before,after,stepFree) {
  const travel = walkingMinutes(before.stage,after.stage,stepFree);
  if (travel === null) return {code:'stairs',required:null};
  const gap = after.start - before.end;
  if (gap < travel) {
    return {code:gap < 0 ? 'overlap' : 'travel',gap,required:travel};
  }
  return null;
}

function brief(row) {
  return row ? {id:row.id,title:row.title,start:row.start,end:row.end,stage:row.stage,
    size:row.size,state:row.state} : null;
}

// 评估单个候选放入某个锁定间隙时被排除的原因（归因到候选本身）。
function assessCandidate(gap,row,stepFree,party) {
  const reasons = [];
  if (row.state === 'cancelled') reasons.push({code:'cancelled',message:'这个场次已经取消'});
  else if (row.state !== 'scheduled') reasons.push({code:'missing',message:'场次不再刊登'});
  if (stepFree && !findStage(row.stage).stepFree) {
    reasons.push({code:'stairs',message:'所在场馆有台阶，不满足仅走无台阶路线'});
  }
  if (party && party > row.size) {
    reasons.push({code:'capacity',party,limit:row.size,excess:party-row.size,
      message:'团体 ' + party + ' 人超过接待上限 ' + row.size + ' 人'});
  }
  const addEdge = (boundary,other,side) => {
    const issue = edgeIssue(boundary,other,stepFree);
    if (!issue || issue.code === 'stairs') return; // 台阶原因已按场次记录
    reasons.push({...issue,edge:[boundary.id,other.id],side,
      message: issue.code === 'overlap'
        ? '与锁定场次时间重叠（' + clockRange(boundary) + ' / ' + clockRange(other) + '）'
        : '两场之间间隔 ' + issue.gap + ' 分钟，步行需 ' + issue.required + ' 分钟'});
  };
  if (gap.before) addEdge(gap.before,row,'after-lock');
  if (gap.after) addEdge(row,gap.after,'before-lock');
  return reasons;
}

function clockRange(row) {
  const fmt = m => String(Math.floor(m/60)).padStart(2,'0') + ':' + String(m%60).padStart(2,'0');
  return fmt(row.start) + '–' + fmt(row.end);
}

// 组合中每一段的间隔/步行余量，供界面展示“为什么能接上”。
function buildLegs(gap,comboRows,stepFree) {
  const sequence = [gap.before,...comboRows,gap.after].filter(Boolean);
  const legs = [];
  for (let i=1;i<sequence.length;i++) {
    const before = sequence[i-1];
    const after = sequence[i];
    const required = walkingMinutes(before.stage,after.stage,stepFree);
    const gap = after.start - before.end;
    legs.push({from:before.id,to:after.id,gap,required:required ?? null,
      slack:required === null ? null : gap-required});
  }
  return legs;
}

// 在一个间隙内枚举所有可依次参加的候选链。边界与逐场硬条件先过滤，
// 相邻候选再用同一套步行/时间规则连边；每条返回组合最后都由 groupCheck 复核。
function enumerateGap(gap,pool,stepFree,party) {
  const nodes = orderSessions(pool.filter(row => {
    if (row.state !== 'scheduled') return false;
    if (stepFree && !findStage(row.stage).stepFree) return false;
    if (party && party > row.size) return false;
    if (gap.before) {
      const travel = walkingMinutes(gap.before.stage,row.stage,stepFree);
      if (travel === null || row.start - gap.before.end < travel) return false;
    }
    if (gap.after) {
      const travel = walkingMinutes(row.stage,gap.after.stage,stepFree);
      if (travel === null || gap.after.start - row.end < travel) return false;
    }
    return true;
  }));
  const canLink = (before,after) => {
    const travel = walkingMinutes(before.stage,after.stage,stepFree);
    return travel !== null && after.start - before.end >= travel;
  };
  const chains = [];
  const seen = new Set();
  let expansions = 0;
  const visit = path => {
    if (path.length >= 2) {
      const key = path.map(row => row.id).join('+');
      if (!seen.has(key)) {
        seen.add(key);
        chains.push(path.map(row => row));
      }
    }
    if (path.length >= MAX_COMBO_FILLERS || expansions >= ENUM_EXPAND_BUDGET) return;
    const last = path[path.length-1];
    for (const next of nodes) {
      expansions++;
      if (path.some(row => row.id === next.id)) continue;
      if (canLink(last,next)) visit([...path,next]);
      if (expansions >= ENUM_EXPAND_BUDGET) break;
    }
  };
  for (const node of nodes) {
    visit([node]);
    if (expansions >= ENUM_EXPAND_BUDGET) break;
  }
  const singles = nodes.map(row => ({
    key:row.id,gapIndex:gap.index,ids:[row.id],length:1,rows:[brief(row)],
    legs:buildLegs(gap,[row],stepFree),
  }));
  const rankedChains = chains
    .map(rows => ({
      key:rows.map(row => row.id).join('+'),gapIndex:gap.index,ids:rows.map(row=>row.id),
      length:rows.length,rows:rows.map(brief),legs:buildLegs(gap,rows,stepFree),
      minSlack:Math.min(...buildLegs(gap,rows,stepFree).map(leg => leg.slack ?? Infinity)),
    }))
    .sort((a,b) => a.length-b.length || b.minSlack-a.minSlack ||
      a.rows[0].start-b.rows[0].start || a.key.localeCompare(b.key))
    .slice(0,MAX_CHAINS_PER_GAP);
  return {singles,chains:rankedChains};
}

// 主入口：rows 为当前赛程（来自已加载数据，不发起任何网络请求）。
// input: {locked:string[], party:number|string|null, stepFree:boolean}
export function recommend(rows,input={}) {
  const party = normalizeParty(input.party);
  const stepFree = input.stepFree === true;
  const locked = [...new Set(Array.isArray(input.locked) ? input.locked : [])]
    .filter(id => typeof id === 'string' && id.length <= 46).slice(0,24);
  const byId = new Map(rows.map(row => [row.id,row]));

  // 已锁定承诺本身先做整趟核对：时间/步行/台阶/人数上限。
  const lockCheck = groupCheck(rows,{ids:locked,stepFree,party});
  const anchorRows = lockCheck.ordered;
  const gaps = [];
  if (anchorRows.length) {
    gaps.push({index:0,before:null,after:brief(anchorRows[0])});
    for (let i=1;i<anchorRows.length;i++) {
      gaps.push({index:gaps.length,before:brief(anchorRows[i-1]),after:brief(anchorRows[i])});
    }
    gaps.push({index:gaps.length,before:brief(anchorRows[anchorRows.length-1]),after:null});
  }

  const pool = rows.filter(row => !locked.includes(row.id));
  const gapModels = gaps.map(gap => {
    const fullGap = {...gap,before:gap.before ? byId.get(gap.before.id) : null,
      after:gap.after ? byId.get(gap.after.id) : null};
    const {singles,chains} = enumerateGap(fullGap,pool,stepFree,party);
    return {
      index:gap.index,
      before:gap.before,after:gap.after,
      label:gap.before && gap.after
        ? clockRange(byId.get(gap.before.id)) + ' ' + gap.before.title + ' → ' +
          clockRange(byId.get(gap.after.id)) + ' ' + gap.after.title
        : gap.after ? '首场锁定之前 · 止于 ' + gap.after.title
          : '末场锁定之后 · 起于 ' + gap.before.title,
      singles,chains,
    };
  });

  // 每个非锁定候选按时间顺序归入唯一的锁定间隙，只展示该间隙下的排除原因，
  // 避免把其它间隙的边界比较当成该候选的理由。
  const candidates = pool.map(row => {
    const placed = orderSessions([...anchorRows,row]);
    const position = placed.findIndex(item => item.id === row.id);
    const anchorsBefore = placed.slice(0,position).filter(item => locked.includes(item.id)).length;
    const gapIndex = Math.min(anchorsBefore,gaps.length-1);
    const gap = gaps[gapIndex];
    const fullGap = {...gap,before:gap.before ? byId.get(gap.before.id) : null,
      after:gap.after ? byId.get(gap.after.id) : null};
    const reasons = assessCandidate(fullGap,row,stepFree,party);
    const soloGap = gapModels.findIndex(g => g.singles.some(s => s.id === row.id));
    return {
      id:row.id,title:row.title,kind:row.kind,stage:row.stage,
      start:row.start,end:row.end,size:row.size,state:row.state,
      gapIndex,soloGap:soloGap >= 0 ? soloGap : null,reasons,
    };
  });

  const proposals = gapModels.flatMap(g => [...g.singles,...g.chains]);
  // 对每条建议做一次权威整趟复核（锁定 + 组合），剔除任何枚举漏网。
  const verified = proposals.filter(proposal => {
    const check = groupCheck(rows,{ids:[...locked,...proposal.ids],stepFree,party});
    return check.groupPossible;
  });
  const verifiedKeys = new Set(verified.map(p => p.key));
  for (const g of gapModels) {
    g.singles = g.singles.filter(p => verifiedKeys.has(p.key));
    g.chains = g.chains.filter(p => verifiedKeys.has(p.key));
  }

  const lockIssues = [...lockCheck.failures,...lockCheck.capacity];
  return {
    party,stepFree,locked,
    ready:locked.length > 0,
    lockCheck,
    locks:anchorRows.map(brief),
    lockIssues,
    gaps:gapModels,
    candidates,
    proposals:gapModels.flatMap(g => [...g.singles,...g.chains]),
    counts:{
      rows:rows.length,locked:locked.length,candidates:candidates.length,
      singles:gapModels.reduce((sum,g) => sum+g.singles.length,0),
      chains:gapModels.reduce((sum,g) => sum+g.chains.length,0),
      proposals:gapModels.reduce((sum,g) => sum+g.singles.length+g.chains.length,0),
    },
  };
}
