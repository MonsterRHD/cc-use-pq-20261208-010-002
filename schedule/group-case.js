import {makeProgram, verifyProgram} from './program.js';

// 少量场次工况：冻结基线的 9 场合成赛程（开场 + 实操竞赛构成领队锁定的两场承诺）。
export function makeGroupSmall() {
  return structuredClone(makeProgram());
}

// 大规模同时间窗工况：在 09:30–10:06 的同一窗口放入 candidates 个
// 互相并行的候选演示，每个占用一个独立合成演示位，因此它们是
// 同一时间窗内的互斥备选；基线 9 场保留为锁定锚点与对照候选。
export function makeGroupLoad({candidates=40,windowStart=570,windowLength=36} = {}) {
  const count = Number.isInteger(candidates) && candidates >= 1 && candidates <= 48
    ? candidates : 40;
  if (!Number.isInteger(windowStart) || windowStart < 0 || windowStart + windowLength > 1439 ||
      !Number.isInteger(windowLength) || windowLength < 1) {
    throw new Error('合成时间窗无效');
  }
  const rows = structuredClone(makeProgram());
  for (let i=1;i<=count;i++) {
    const number = String(i).padStart(2,'0');
    rows.push({
      id:'window-demo-' + number,
      title:'同窗刺绣演示候选 ' + number,
      kind:'demo',
      stage:'bench-' + number,
      start:windowStart,
      end:windowStart + windowLength,
      size:80,
      state:'scheduled',
      reason:'',
    });
  }
  return verifyProgram(rows);
}
