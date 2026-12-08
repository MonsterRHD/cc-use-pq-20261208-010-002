import {orderSessions} from '../schedule/program.js';
import {arrange,restorePlan} from '../schedule/itinerary.js';
import {groupCheck,normalizeParty,restoreGroup} from '../schedule/group-party.js';

export function createState(initial,rawPlan,rawGroup) {
  let active = {day:initial.day,version:initial.version,rows:[...initial.rows]};
  const plan = restorePlan(rawPlan);
  const group = restoreGroup(rawGroup);
  let statePlan = {...plan,party:group.party,locked:group.locked};
  let recent = [];
  const callbacks = new Set();

  function announce(action) {
    for (const callback of callbacks) callback(action);
  }

  function receive(event) {
    if (event.version <= active.version) return 'duplicate';
    if (event.version !== active.version + 1 || !active.rows.some(row => row.id === event.session.id)) {
      return 'gap';
    }
    active = {
      ...active,
      version:event.version,
      rows:orderSessions(active.rows.map(row => row.id === event.session.id ? event.session : row)),
    };
    recent = [event,...recent].slice(0,6);
    announce('schedule');
    return 'accepted';
  }

  function replace(next) {
    if (next.day !== active.day || next.version < active.version) return false;
    active = {day:next.day,version:next.version,rows:[...next.rows]};
    recent = recent.filter(event => event.version <= next.version);
    announce('schedule');
    return true;
  }

  function choose(id) {
    if (statePlan.ids.includes(id)) {
      // 从计划移除时同时解除锁定，避免锁定集合引用已不在计划中的场次。
      statePlan = {...statePlan,
        ids:statePlan.ids.filter(value => value !== id),
        locked:statePlan.locked.filter(value => value !== id)};
    } else {
      if (!active.rows.some(row => row.id === id && row.state === 'scheduled') || statePlan.ids.length === 24) {
        return false;
      }
      statePlan = {...statePlan,ids:[...statePlan.ids,id]};
    }
    announce('plan');
    return true;
  }

  // 锁定必到场次：即使场次后来取消/改期也保留锁定，由界面暴露冲突供领队调整，
  // 赛程更新链路绝不删除锁定项。
  function lock(id) {
    if (!active.rows.some(row => row.id === id)) return false;
    if (statePlan.locked.includes(id)) return true;
    const ids = statePlan.ids.includes(id) ? statePlan.ids : [...statePlan.ids,id];
    if (ids.length > 24) return false;
    statePlan = {...statePlan,ids,locked:[...statePlan.locked,id]};
    announce('plan');
    return true;
  }

  // 仅取消“必到”标记，场次仍留在随身计划中。
  function unlock(id) {
    if (!statePlan.locked.includes(id)) return true;
    statePlan = {...statePlan,locked:statePlan.locked.filter(value => value !== id)};
    announce('plan');
    return true;
  }

  // 解除承诺并把场次移出整趟计划（冲突调整动作）。
  function remove(id) {
    statePlan = {...statePlan,
      ids:statePlan.ids.filter(value => value !== id),
      locked:statePlan.locked.filter(value => value !== id)};
    announce('plan');
    return true;
  }

  // 接受一条建议组合：锁定项原样保留，可选场次替换为建议组合。
  function acceptProposal(ids) {
    const additions = [...new Set(Array.isArray(ids) ? ids : [])]
      .filter(id => typeof id === 'string' && active.rows.some(row => row.id === id));
    const nextIds = [...new Set([...statePlan.locked,...additions])];
    if (nextIds.length > 24) return false;
    statePlan = {...statePlan,ids:nextIds};
    announce('plan');
    return true;
  }

  function setParty(value) {
    statePlan = {...statePlan,party:normalizeParty(value)};
    announce('plan');
  }

  return {
    receive,replace,choose,lock,unlock,remove,acceptProposal,setParty,
    subscribe(callback) {
      callbacks.add(callback);
      return () => callbacks.delete(callback);
    },
    setStepFree(stepFree) {
      statePlan = {...statePlan,stepFree:Boolean(stepFree)};
      announce('plan');
    },
    get() {
      return {...active,ids:[...statePlan.ids],stepFree:statePlan.stepFree,
        party:statePlan.party,locked:[...statePlan.locked],recent:[...recent]};
    },
    itinerary() {
      return arrange(active.rows,statePlan.ids,statePlan.stepFree);
    },
    groupCheck() {
      return groupCheck(active.rows,{ids:statePlan.ids,stepFree:statePlan.stepFree,party:statePlan.party});
    },
    save() {
      return JSON.stringify({ids:statePlan.ids,stepFree:statePlan.stepFree});
    },
    saveGroup() {
      return JSON.stringify({party:statePlan.party,locked:statePlan.locked});
    },
  };
}
