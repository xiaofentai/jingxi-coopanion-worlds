import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  firedEntry, markExpired, markPushed, parseReminderTime, parseTodoEntry, readReminders,
  reminderStatus, reminderTime, todoEntry, todoId, writeReminders,
} from '../src/todo.ts';
import { createLedgerTools } from '../src/tools.ts';

const NOW = Date.parse('2026-12-12T10:00:00Z');
// 东八区：本地 = UTC + 480 分钟
const TZ = 480;

test('时间参数：at 绝对、in 相对（含跨天），当场算成绝对时间', () => {
  const at = parseReminderTime('2026-12-15T09:00', '', NOW, TZ, '2026-12-12');
  assert.deepEqual(at, { ok: true, at: '2026-12-15T09:00' });

  // UTC 10:00 = 本地 18:00；30m 后 = 本地 18:30
  assert.deepEqual(parseReminderTime('', '30m', NOW, TZ, '2026-12-12'), { ok: true, at: '2026-12-12T18:30' });
  // 3d 后 = 12-15 本地 18:00
  assert.deepEqual(parseReminderTime('', '3d', NOW, TZ, '2026-12-12'), { ok: true, at: '2026-12-15T18:00' });
  // 两个都不给 = 不设提醒
  assert.deepEqual(parseReminderTime('', '', NOW, TZ, '2026-12-12'), { ok: true, at: '' });
});

test('时间参数：坏写法一律拒，不猜「明天下午」', () => {
  for (const [at, inn] of [
    ['2026-12-15 09:00', ''],
    ['明天下午', ''],
    ['', 'tomorrow'],
    ['', '31d'],
    ['2026-12-01T09:00', ''],
    ['2026-12-15T09:00', '30m'],
  ]) {
    const r = parseReminderTime(at, inn, NOW, TZ, '2026-12-12');
    assert.equal(r.ok, false, `${at}/${inn} 应该被拒`);
  }
  assert.equal(parseReminderTime('', '30m', NOW, 0, '2026-12-12').ok, true);
});

test('reminderTime 按配置时区算 UTC 毫秒（跨天也对）', () => {
  // 本地 2026-12-15 09:00 东八区 = UTC 2026-12-15 01:00
  assert.equal(reminderTime('2026-12-15T09:00', 480), Date.parse('2026-12-15T01:00:00Z'));
  assert.equal(reminderTime('坏值', 0), null);
});

test('标记：写入时加、读回时拆；正文不被标记污染', () => {
  const text = '交表，别忘';
  const entry = todoEntry(text, '2026-12-15T09:00');
  assert.equal(entry, '[提醒 2026-12-15T09:00] 交表，别忘');
  assert.deepEqual(parseTodoEntry(entry), { text, at: '2026-12-15T09:00', fired: false });
  assert.deepEqual(parseTodoEntry('- ' + entry), { text, at: '2026-12-15T09:00', fired: false });
  assert.deepEqual(parseTodoEntry(text), { text, at: null, fired: false });
  assert.equal(todoEntry(text, null), text);

  // 响过之后标记翻成「已提醒」，但正文和 id 都不变——账本还对得上，重启不会再响
  const fired = firedEntry(entry);
  assert.equal(fired, '[已提醒 2026-12-15T09:00] 交表，别忘');
  assert.deepEqual(parseTodoEntry(fired), { text, at: '2026-12-15T09:00', fired: true });
  assert.equal(todoId(parseTodoEntry(fired).text), todoId(text));
  // 正文改一个字，id 就变——老提醒作废
  assert.notEqual(todoId(text), todoId(text + '。'));
  assert.equal(todoId(text), todoId('  ' + text + '  '));
});

test('账本：读不到当空、写回能读回、push/expired 都留痕', () => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-todo-'));
  try {
    assert.deepEqual(readReminders(root), {});
    const id = todoId('交表');
    const store = readReminders(root);
    store[id] = { at: '2026-12-15T09:00', text: '交表', fingerprint: todoId('交表') };
    writeReminders(root, store);
    assert.deepEqual(readReminders(root), store);

    markPushed(store, id, '2026-12-15T09:00:30Z');
    assert.equal(store[id]!.pushedAt, '2026-12-15T09:00:30Z');
    writeReminders(root, store);
    assert.equal(readReminders(root)[id]!.pushedAt, '2026-12-15T09:00:30Z');

    const id2 = todoId('另一条');
    store[id2] = { at: '2026-12-11T09:00', text: '另一条', fingerprint: 'x' };
    markExpired(store, id2);
    assert.equal(store[id2]!.expired, true);

    const stat = reminderStatus(store);
    assert.equal(stat.total, 2);
    assert.equal(stat.pending, 0);
    assert.equal(stat.expired, 1);
    assert.equal(stat.next, null);

    const fresh: typeof store = { [id]: { at: '2026-12-20T09:00', text: '交表', fingerprint: 'x' } };
    assert.deepEqual(reminderStatus(fresh), { total: 1, pending: 1, expired: 0, next: '2026-12-20T09:00' });

    // 账本坏了不让工具起不来
    writeFileSync(join(root, 'data', 'memory-ledger', 'todo-reminders.json'), 'not json', 'utf8');
    assert.deepEqual(readReminders(root), {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** 直接建一套工具，带账本目录和时区，测 ml_todo 端到端。 */
function todoSandbox(run: (tools: (name: string, args: Record<string, unknown>) => string, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'ledger-mltodo-'));
  const folder = join(root, 'workspace');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, '超近期.md'), [
    '# 超近期', '', '## 12-12（周六）', '- 今天的一条。', '',
    '## 还挂着', '- **11-30** 讲清的闭环。', '',
  ].join('\n'), 'utf8');
  const notified: string[] = [];
  const tools = createLedgerTools({
    folder: () => folder,
    rules: () => '超近期.md|catalog|4|',
    backupDir: () => join(root, 'backups'),
    today: () => '2026-12-12',
    todayFile: () => '超近期.md',
    pastFile: () => '近期.md',
    archiveFile: () => '',
    reminderDir: () => root,
    tzOffsetMinutes: () => 480,
    nowMs: () => NOW,
    todoStatus: () => reminderStatus(readReminders(root)),
    onReminder: (action, id) => notified.push(`${action}:${id}`),
  });
  const call = (name: string, args: Record<string, unknown>) =>
    String(tools.find((tool) => tool.name === name)?.handler(args as never) ?? '');
  try { run(call, root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('ml_todo view：按条号列出，标出提醒', () => {
  todoSandbox((call) => {
    const view = call('ml_todo', { action: 'view' });
    assert.match(view, /「还挂着」1 条/);
    assert.match(view, /1\. \*\*11-30\*\* 讲清的闭环/);
    assert.match(view, /提醒：待响 0 条｜过期 0 条｜下一次 没有/);
  });
});

test('ml_todo add：写进还挂着、带标记、落账并通知世界设定时器', () => {
  todoSandbox((call, root) => {
    const receipt = call('ml_todo', { action: 'add', text: '交表，别忘', in: '3d' });
    assert.match(receipt, /已记进「还挂着」：交表，别忘/);
    assert.match(receipt, /提醒 2026-12-15T18:00 到点推一条；单次，响过就清/);

    const raw = readFileSync(join(root, 'workspace', '超近期.md'), 'utf8');
    assert.match(raw, /- \[提醒 2026-12-15T18:00\] 交表，别忘/);

    const store = readReminders(root);
    const id = todoId('交表，别忘');
    assert.equal(store[id]!.at, '2026-12-15T18:00');
    assert.equal(store[id]!.text, '交表，别忘');
    assert.equal(store[id]!.pushedAt, undefined);

    const view = call('ml_todo', { action: 'view' });
    assert.match(view, /2\. 交表，别忘（提醒 2026-12-15T18:00）/);
    assert.match(view, /待响 1 条｜过期 0 条｜下一次 12-15 18:00/);
  });
});

test('ml_todo add：没时间就只写正文；坏时间一律拒且不写盘', () => {
  todoSandbox((call, root) => {
    assert.match(call('ml_todo', { action: 'add', text: '单纯记一条' }), /已记进「还挂着」：单纯记一条/);
    assert.deepEqual(readReminders(root), {});

    const before = readFileSync(join(root, 'workspace', '超近期.md'), 'utf8');
    const bad = call('ml_todo', { action: 'add', text: '别写', in: '明天下午' });
    assert.match(bad, /机器算不准/);
    assert.match(bad, /没有写盘/);
    assert.equal(readFileSync(join(root, 'workspace', '超近期.md'), 'utf8'), before);
  });
});

test('ml_check 报待办状态，过期未处理的要点名', () => {
  todoSandbox((call, root) => {
    call('ml_todo', { action: 'add', text: '交表', at: '2026-12-15T09:00' });
    // 直接改账本模拟一条过期
    const store = readReminders(root);
    const id = Object.keys(store)[0]!;
    markExpired(store, id);
    writeReminders(root, store);
    const check = call('ml_check', {});
    assert.match(check, /待办：1 条｜待响 0 条｜下一次 没有｜过期 1 条未处理（用 ml_todo\(view\) 看）/);
  });
});

test('ml_todo done：按条号了结，正文和账本一起清', () => {
  todoSandbox((call, root) => {
    call('ml_todo', { action: 'add', text: '交表', at: '2026-12-15T09:00' });
    assert.ok(Object.keys(readReminders(root)).length === 1);
    const receipt = call('ml_todo', { action: 'done', n: 2 });
    assert.match(receipt, /已了结「交表」，还剩 1 条/);
    assert.deepEqual(readReminders(root), {});
    const raw = readFileSync(join(root, 'workspace', '超近期.md'), 'utf8');
    assert.doesNotMatch(raw, /交表/);
    assert.match(call('ml_todo', { action: 'view' }), /1 条/);
  });
});

