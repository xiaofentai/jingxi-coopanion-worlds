import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  allDone, beginTask, clearTask, completeStep, dropStep, isExpired,
  MAX_STEPS, nextStep, readTask, sortSteps, TASK_TTL_MS, writeTask,
} from '../src/tasks.ts';

const NOW = 1_760_000_000_000;

test('排序：读 → 写 → 查 → 说话，同 kind 内保持提交顺序', () => {
  const sorted = sortSteps([
    { text: '打招呼', kind: 'speak' },
    { text: '查信箱', kind: 'check' },
    { text: '读记忆', kind: 'read' },
    { text: '写大事记', kind: 'write' },
    { text: '再读一条', kind: 'read' },
  ]);
  assert.deepEqual(sorted.map((s) => s.text), ['读记忆', '再读一条', '写大事记', '查信箱', '打招呼']);
  assert.ok(sorted.every((s) => s.done === false));
});

test('排序：没标 kind 的当 check，落在读写之后、说话之前', () => {
  const sorted = sortSteps([
    { text: '打招呼', kind: 'speak' },
    { text: '没标的' },
    { text: '读一下', kind: 'read' },
  ]);
  assert.deepEqual(sorted.map((s) => s.text), ['读一下', '没标的', '打招呼']);
});

test('begin：fromUser 必填；主人安排的要有 ack，自己起的可以没有', () => {
  const ok = beginTask({ title: '检查记忆', fromUser: true, ack: '好，这就去看看', steps: [{ text: '查一下', kind: 'check' }] }, NOW);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.value.fromUser, true);
    assert.equal(ok.value.ack, '好，这就去看看');
    assert.equal(ok.value.steps.length, 1);
    assert.equal(ok.value.createdAt, NOW);
  }

  const self = beginTask({ title: '整理记忆', fromUser: false, ack: '', steps: [{ text: '查一下' }] }, NOW);
  assert.equal(self.ok, true);
  if (self.ok) assert.equal(self.value.fromUser, false);

  // 没说 fromUser / 说成别的类型都拒
  assert.match(beginTask({ title: 't', ack: 'a', steps: [{ text: 'x' }] }, NOW).ok === false
    ? (beginTask({ title: 't', ack: 'a', steps: [{ text: 'x' }] }, NOW) as { error: string }).error : '', /fromUser/);
  assert.equal(beginTask({ title: 't', fromUser: 'yes' as unknown as boolean, ack: 'a', steps: [{ text: 'x' }] }, NOW).ok, false);
  // 主人安排的缺 ack 拒；自己起的缺 ack 放行
  assert.match(beginTask({ title: 't', fromUser: true, ack: '', steps: [{ text: 'x' }] }, NOW).ok === false
    ? (beginTask({ title: 't', fromUser: true, ack: '', steps: [{ text: 'x' }] }, NOW) as { error: string }).error : '', /ack/);

  assert.match(beginTask({ title: '', fromUser: true, ack: 'a', steps: [{ text: 'x' }] }, NOW).ok === false
    ? (beginTask({ title: '', fromUser: true, ack: 'a', steps: [{ text: 'x' }] }, NOW) as { error: string }).error : '', /title/);
  assert.equal(beginTask({ title: 't', fromUser: true, ack: 'a', steps: [] }, NOW).ok, false);
  assert.equal(beginTask({ title: 't', fromUser: false, ack: '', steps: [{ text: '' }] }, NOW).ok, false);
  assert.equal(beginTask({ title: 't', fromUser: false, ack: '', steps: Array.from({ length: MAX_STEPS + 1 }, () => ({ text: 'x' })) }, NOW).ok, false);
});

test('next / complete：一件一件推进，做完返回 null', () => {
  const built = beginTask({
    title: '办三件',
    fromUser: true,
    ack: '好',
    steps: [{ text: 'A', kind: 'read' }, { text: 'B', kind: 'write' }, { text: 'C', kind: 'speak' }],
  }, NOW);
  assert.equal(built.ok, true);
  if (!built.ok) return;
  let state = built.value;

  assert.deepEqual(nextStep(state) && [nextStep(state)!.index, nextStep(state)!.total, nextStep(state)!.step.text], [1, 3, 'A']);
  const a = completeStep(state); assert.equal(a.ok, true); if (a.ok) state = a.value;
  assert.equal(nextStep(state)!.step.text, 'B');
  const b = completeStep(state); assert.equal(b.ok, true); if (b.ok) state = b.value;
  assert.equal(nextStep(state)!.step.text, 'C');
  const c = completeStep(state); assert.equal(c.ok, true); if (c.ok) state = c.value;
  assert.equal(nextStep(state), null);
  assert.equal(allDone(state), true);
  assert.equal(completeStep(state).ok, false);
});

test('drop：按 1 起序号放弃，跳过它推进到下一件', () => {
  const built = beginTask({ title: 't', fromUser: false, ack: '', steps: [{ text: 'A' }, { text: 'B' }] }, NOW);
  if (!built.ok) return;
  const dropped = dropStep(built.value, 1);
  assert.equal(dropped.ok, true);
  if (dropped.ok) assert.equal(nextStep(dropped.value)!.step.text, 'B');
  assert.equal(dropStep(built.value, 0).ok, false);
  assert.equal(dropStep(built.value, 3).ok, false);
});

test('过期：超过 TTL 自动作废', () => {
  const built = beginTask({ title: 't', fromUser: false, ack: '', steps: [{ text: 'x' }] }, NOW);
  if (!built.ok) return;
  assert.equal(isExpired(built.value, NOW + TASK_TTL_MS - 1), false);
  assert.equal(isExpired(built.value, NOW + TASK_TTL_MS + 1), true);
});

test('落盘：写完读回一致（含 fromUser）；老文件没 fromUser 按 true；坏文件/过期当没有；finish 留底', () => {
  const dir = mkdtempSync(join(tmpdir(), 'task-'));
  const file = join(dir, 'task.json');
  const built = beginTask({ title: '检查记忆', fromUser: false, ack: '', steps: [{ text: '查一下', kind: 'check' }] }, NOW);
  if (!built.ok) return;

  writeTask(file, built.value);
  const back = readTask(file, NOW + 1000);
  assert.equal(back?.title, '检查记忆');
  assert.equal(back?.fromUser, false);
  assert.equal(back?.steps[0]!.text, '查一下');
  assert.ok(readFileSync(file, 'utf8').includes('"fromUser"'));

  // 老格式（0.4.0）没有 fromUser：按 true 处理，那时一律会说话
  writeFileSync(file, JSON.stringify({ title: '老的', ack: '好', steps: [{ text: 'x', kind: 'check', done: false }], createdAt: NOW }), 'utf8');
  assert.equal(readTask(file, NOW)?.fromUser, true);

  // 过期
  assert.equal(readTask(file, NOW + TASK_TTL_MS + 1), null);
  // 坏文件不重建
  writeFileSync(file, '{bad json', 'utf8');
  assert.equal(readTask(file, NOW), null);
  assert.equal(readFileSync(file, 'utf8'), '{bad json');

  clearTask(file);
  assert.equal(readTask(file, NOW), null);
});
