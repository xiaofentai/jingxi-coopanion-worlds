import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTaskTools, TASK_TOOL_DECL } from '../src/tools.ts';
import { readTask } from '../src/tasks.ts';
import { IdleNudgeWorld } from '../src/world.ts';

function box(now = 1_760_000_000_000) {
  const dir = mkdtempSync(join(tmpdir(), 'tasktool-'));
  const file = join(dir, 'task.json');
  const tools = createTaskTools({ taskFile: () => file, now: () => now });
  const tool = tools[0]!;
  return { file, tool, run: (args: Record<string, unknown>) => tool.handler(args) as string };
}

test('声明：只有 task 一个工具，参数校验完整', () => {
  assert.equal(TASK_TOOL_DECL.name, 'task');
  const props = (TASK_TOOL_DECL.parameters as { properties: Record<string, unknown> }).properties;
  for (const key of ['action', 'fromUser', 'title', 'ack', 'steps', 'summary', 'index']) {
    assert.ok(props[key], `缺参数 ${key}`);
  }
  assert.equal(props['text'], undefined, 'report 已去掉，不该还留 text');
  const actionEnum = (props['action'] as { enum: string[] }).enum;
  assert.deepEqual(actionEnum, ['begin', 'next', 'done', 'finish', 'list', 'drop']);
});

test('主人安排的任务：begin 回执先说 ack、同一回复里接着 next，且中间不用报', () => {
  const { run } = box();
  const out = run({
    action: 'begin', fromUser: true, title: '检查记忆', ack: '好，这就去看看',
    steps: [
      { text: '跟主人打招呼', kind: 'speak' },
      { text: '查 ml_check', kind: 'read' },
      { text: '补 12-08', kind: 'write' },
    ],
  });
  assert.match(out, /已记下主人安排的任务「检查记忆」/);
  assert.match(out, /好，这就去看看/);
  assert.match(out, /说完不要停/);
  assert.match(out, /task\(action="next"\)/);
  assert.match(out, /中间一件件做就行，不用跟人报进度/);
  // 排序后：读在写前、说话在最后
  assert.ok(out.indexOf('[read] 查 ml_check') < out.indexOf('[write] 补 12-08'));
  assert.ok(out.indexOf('[write] 补 12-08') < out.indexOf('[speak] 跟主人打招呼'));
});

test('自己起的任务：begin 回执不说 ack、全程不用跟人报', () => {
  const { run } = box();
  const out = run({
    action: 'begin', fromUser: false, title: '整理记忆', ack: '',
    steps: [{ text: '查一下', kind: 'read' }, { text: '写一下', kind: 'write' }],
  });
  assert.match(out, /已记下自己起的任务「整理记忆」/);
  assert.match(out, /不用跟人说/);
  assert.doesNotMatch(out, /先说|开口通道|说这句/);
  assert.match(out, /task\(action="next"\)/);
});

test('begin 缺 fromUser 被拒（逼模型先分清是谁安排的任务）', () => {
  const { run, file } = box();
  const out = run({ action: 'begin', title: '办事', ack: '好', steps: [{ text: 'A' }] });
  assert.match(out, /fromUser/);
  assert.equal(readTask(file, 0), null);
});

test('主人安排：完整一轮 begin → next → done → done → finish，中间不说话', () => {
  const { run, file } = box();
  run({ action: 'begin', fromUser: true, title: '办两件', ack: '好', steps: [{ text: 'A', kind: 'read' }, { text: 'B', kind: 'speak' }] });

  const n1 = run({ action: 'next' });
  assert.match(n1, /第 1\/2 件/);
  assert.match(n1, /A/);
  assert.match(n1, /task\(action="done"\)/);
  assert.doesNotMatch(n1, /开口通道|报进度用/);

  const d1 = run({ action: 'done' });
  assert.match(d1, /已记第 1 件完成/);
  assert.match(d1, /第 2\/2 件/);
  assert.equal(readTask(file, 0)?.steps[0]!.done, true);

  // 全部做完：next 提示 finish 要带 summary
  const n2 = run({ action: 'done' });
  assert.match(n2, /task\(action="finish", summary/);

  const fin = run({ action: 'finish', summary: '都办好了' });
  assert.match(fin, /用开口通道说给人：都办好了/);
  assert.equal(readTask(file, 0), null);
});

test('主人安排的任务 finish 缺 summary 被拒，任务还在', () => {
  const { run, file } = box();
  run({ action: 'begin', fromUser: true, title: '办事', ack: '好', steps: [{ text: 'A' }] });
  const out = run({ action: 'finish' });
  assert.match(out, /要给一句总结（summary）/);
  assert.ok(readTask(file, 0), '任务不该被清掉');
});

test('自己起的任务：完整一轮 finish 不用 summary、全程不说', () => {
  const { run, file } = box();
  run({ action: 'begin', fromUser: false, title: '办一件', ack: '', steps: [{ text: 'A', kind: 'read' }] });
  assert.match(run({ action: 'next' }), /task\(action="done"\)/);
  const done = run({ action: 'done' });
  assert.match(done, /task\(action="finish"\)/);
  assert.match(done, /不用跟人说/);
  const fin = run({ action: 'finish' });
  assert.match(fin, /收尾。这是自己起的事，不用跟人说/);
  assert.equal(readTask(file, 0), null);
});

test('有活跃任务时再 begin 会被拒，不静默覆盖', () => {
  const { run } = box();
  run({ action: 'begin', fromUser: false, title: '第一件', ack: '', steps: [{ text: 'A' }] });
  const out = run({ action: 'begin', fromUser: false, title: '第二件', ack: '', steps: [{ text: 'B' }] });
  assert.match(out, /已有一件活跃任务「第一件」/);
});

test('没有任务时 next / done 给出可行动的提示', () => {
  const { run } = box();
  assert.match(run({ action: 'next' }), /没有活跃任务/);
  assert.match(run({ action: 'done' }), /没有活跃任务/);
});

test('list 显示进度；全部做完再 done 报错', () => {
  const { run, file } = box();
  run({ action: 'begin', fromUser: false, title: 't', ack: '', steps: [{ text: 'A' }, { text: 'B' }] });
  const list = run({ action: 'list' });
  assert.match(list, /0\/2 步/);
  assert.match(list, /· 1\./);
  run({ action: 'done' });
  run({ action: 'done' });
  assert.match(run({ action: 'done' }), /没有未完成的事了/);
  assert.equal(readTask(file, 0)?.steps.every((s) => s.done), true);
});

function worldWith(taskEnabled: boolean | undefined): IdleNudgeWorld {
  const dir = mkdtempSync(join(tmpdir(), 'task-switch-'));
  const settings: Record<string, unknown> = {
    heartbeatEnabled: false, noteEnabled: false, greetingEnabled: false,
    idleMinutes: 40, tickSeconds: 15, maxPerDay: 48, heartbeatText: '',
    slots: [{ from: '', to: '', perDay: 0 }], noteGapMinutes: 120, noteText: '',
    greetings: [{ time: '', jitter: 20 }, { time: '', jitter: 20 }],
  };
  if (taskEnabled !== undefined) settings.taskEnabled = taskEnabled;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    worlds: { 'idle-nudge': { enabled: true, settings } },
  }), 'utf8');
  return new IdleNudgeWorld({ cfg: { enabled: true }, timezone: 'Asia/Shanghai', botDir: dir, dataDir: dir });
}

test('开关：taskEnabled=false 不给工具，true/缺省给，设置页有这张卡', () => {
  assert.deepEqual(worldWith(false).tools().map((t) => t.name), []);
  assert.deepEqual(worldWith(true).tools().map((t) => t.name), ['task']);
  // 老配置没有这个键：缺省给工具（默认开，要真机验证）
  assert.deepEqual(worldWith(undefined).tools().map((t) => t.name), ['task']);

  // 设置页真有这张卡，且字段值来自 settings
  const payload = (worldWith(true) as unknown as {
    panelPayload: () => { sections: Array<{ id: string; fields: Array<{ key: string; value: unknown }> }> };
  }).panelPayload();
  const card = payload.sections.find((s) => s.id === 'task');
  assert.ok(card, '设置页缺「任务工具」卡');
  assert.equal(card!.fields.find((f) => f.key === 'taskEnabled')?.value, true);
  const payloadOff = (worldWith(false) as unknown as {
    panelPayload: () => { sections: Array<{ id: string; fields: Array<{ key: string; value: unknown }> }> };
  }).panelPayload();
  assert.equal(payloadOff.sections.find((s) => s.id === 'task')!.fields.find((f) => f.key === 'taskEnabled')?.value, false);
});
