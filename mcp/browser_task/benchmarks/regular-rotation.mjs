import { createHash } from 'node:crypto';

function rotationOffset(seed, length) {
  const value = String(seed);
  const number = /^\d+$/.test(value)
    ? BigInt(value)
    : BigInt(createHash('sha256').update(value).digest().readUInt32BE());
  return Number(number % BigInt(length));
}

export function selectRegularSuite({ base, mobile, reserve, seed, mode = 'rolling' }) {
  if (!['legacy', 'fixed', 'rolling', 'all'].includes(mode)) {
    throw new Error('Unknown regular suite mode: ' + mode);
  }
  const taxonomy = { ...base.taxonomy };
  const mobileTasks = mode === 'legacy' ? [] : mobile.tasks;
  if (mode !== 'legacy') Object.assign(taxonomy, mobile.taxonomy);
  const retired = new Set();
  let additions = [];
  if (mode === 'rolling' || mode === 'all') {
    Object.assign(taxonomy, reserve.taxonomy);
    const pool = reserve.tasks;
    const slots = new Set();
    for (const task of pool) {
      const previous = base.tasks.find(item => item.id === task.replaces);
      if (!previous || previous.gate || previous.expect?.errorCode || previous.pinned ||
          previous.expect?.defects?.expected?.length === 0 || slots.has(task.replaces) ||
          ['category', 'subcategory', 'complexity', 'mode'].some(key => previous[key] !== task[key])) {
        throw new Error('Invalid regular replacement slot for ' + task.id);
      }
      slots.add(task.replaces);
    }
    if (mode === 'rolling') {
      const size = reserve.windowSize;
      if (!Number.isInteger(size) || size < 1 || size >= pool.length) {
        throw new Error('Regular windowSize must be positive and smaller than the reserve pool');
      }
      // Only explicitly paired slots rotate. Adjacent numeric periods share size - 1 replacements.
      const offset = rotationOffset(seed, pool.length);
      additions = Array.from({ length: size }, (_, i) => pool[(offset + i) % pool.length]);
      for (const task of additions) retired.add(task.replaces);
    } else {
      additions = pool;
    }
  }
  return {
    ...base,
    taxonomy,
    tasks: [...base.tasks.filter(task => !retired.has(task.id)), ...mobileTasks, ...additions],
    rotation: {
      seed, mode, retired: [...retired], added: additions.map(t => t.id),
      mobile: mobileTasks.map(t => t.id),
    },
  };
}
