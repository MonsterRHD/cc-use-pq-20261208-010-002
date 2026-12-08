import {arrange} from './itinerary.js';

// 团体人数上限取最大场馆容量；任何超过该值的团体都不可能通过场次接待核对。
export const PARTY_MAX = 160;

export function normalizeParty(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > PARTY_MAX) {
    throw new Error('团体人数需为 1–' + PARTY_MAX + ' 的整数');
  }
  return n;
}

export function restoreGroup(raw) {
  if (!raw) return {party:null,locked:[]};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object') throw new Error('团体偏好无效');
    const party = normalizeParty(value.party);
    const locked = Array.isArray(value.locked)
      ? [...new Set(value.locked.filter(id => typeof id === 'string' && id.length <= 46))].slice(0,24)
      : [];
    return {party,locked};
  } catch {
    // 损坏的团体偏好不阻止打开赛程台。
    return {party:null,locked:[]};
  }
}

// 团体人数与每一场次接待上限（row.size）的核对。
// 该上限只是规划约束：通过核对不等于预留席位。
export function capacityFailures(rows,ids,party) {
  const size = normalizeParty(party);
  if (!size) return [];
  const byId = new Map(rows.map(row => [row.id,row]));
  const failures = [];
  for (const id of new Set(ids)) {
    const row = byId.get(id);
    if (row && row.state === 'scheduled' && size > row.size) {
      failures.push({
        id,code:'capacity',party:size,limit:row.size,excess:size-row.size,
        message:'团体 ' + size + ' 人超过「' + row.title + '」面向团体的接待上限 ' + row.size +
          ' 人（上限仅作核对，不会自动预留席位）',
      });
    }
  }
  return failures;
}

// 整趟计划核对：时间/步行/台阶（arrange）+ 团体人数上限。
export function groupCheck(rows,selection) {
  const party = normalizeParty(selection?.party);
  const ids = Array.isArray(selection?.ids) ? selection.ids : [];
  const stepFree = selection?.stepFree === true;
  const itinerary = arrange(rows,ids,stepFree);
  const capacity = capacityFailures(rows,ids,party);
  return {
    ...itinerary,
    party,
    capacity,
    groupPossible: itinerary.possible && capacity.length === 0,
  };
}
