import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseDoc } from '../src/parse.ts';
import {
  findHangBlock, grandAskText, guessSince, hangFingerprint, hangReviewText, resolveHangSince,
} from '../src/nudge.ts';
import { clampSettings, seedSettings } from '../src/settings.ts';
import type { MemoryLedgerConfigSection } from '../src/config.ts';

const cfg = (part: Partial<MemoryLedgerConfigSection> = {}) => ({
  folder: 'workspace', todayFile: '超近期.md', pastFile: '近期.md',
  archiveFile: 'archive/大事记-归档.md', recallOnSpeak: false, preactivate: false,
  preactivatePerDay: 20, gameRoute: false, rule1: '', rule2: '', rule3: '', rule4: '', rule5: '',
  extraRules: '', listOthers: false, listMax: 12, exclude: '', ...part,
} as MemoryLedgerConfigSection);

test('找「还挂着」：先按名字，名字改过就退到第一块特殊块', () => {
  const text = [
    '# 超近期', '', '## 12-07（周日）', '- 六人局我赢了。', '',
    '## 别的事', '- 一条没有日期的块。', '',
    '## 还挂着', '- 星邮凭据还等着。', '',
  ].join('\n');
  const doc = parseDoc(text, '超近期.md', 2026, '2026-12-08');
  assert.equal(findHangBlock(doc.blocks)?.title, '还挂着');

  const renamed = text.replace('## 还挂着', '## 悬着');
  const doc2 = parseDoc(renamed, '超近期.md', 2026, '2026-12-08');
  assert.equal(findHangBlock(doc2.blocks)?.title, '别的事');

  const plain = parseDoc('# 超近期\n\n## 12-07（周日）\n- 一条。\n', '超近期.md', 2026, '2026-12-08');
  assert.equal(findHangBlock(plain.blocks), null);
});

test('指纹只认内容和标题，顺序变了也算变', () => {
  const a = hangFingerprint('还挂着', ['- 一件。', '- 两件。']);
  assert.equal(a, hangFingerprint('还挂着', ['- 一件。', '- 两件。']));
  assert.notEqual(a, hangFingerprint('还挂着', ['- 两件。', '- 一件。']));
  assert.notEqual(a, hangFingerprint('悬着', ['- 一件。', '- 两件。']));
  assert.notEqual(a, hangFingerprint('还挂着', ['- 一件。']));
});

test('第一次从条目日期推起点：全日期和短日期都认，跨年不推到未来', () => {
  const entries = [
    '- **11-20** 查清是 FFA 合并。',
    '- **2026-11-25 13:15** 他放开了名额。',
    '- **11-30** 讲清闭环。',
    '- 没有日期的一条。',
  ];
  assert.equal(guessSince(entries, '2026-12-08'), '2026-11-30');
  assert.equal(guessSince(['- 没有日期的一条。'], '2026-12-08'), null);
  // 12-28 在 2027-01-01 看来是去年，不能推成未来
  assert.equal(guessSince(['- **12-28** 那天'], '2027-01-01'), '2026-12-28');
  // 明天（半年以内）照今年，不误伤
  assert.equal(guessSince(['- **12-09** 约了'], '2026-12-08'), '2026-12-09');
});

test('大事记那一问：今天挑一件、带日期和照抄写法，不写成「不用回」的通知', () => {
  const zh = grandAskText('2026-12-08', 'zh');
  assert.match(zh, /今天发生不少事，挑一件最值得留久的写进大事记/);
  assert.doesNotMatch(zh, /这几天发生了不少事/);
  assert.match(zh, /只写够格的那件，不要把流水账搬进来/);
  assert.match(zh, /\*\*2026-12-08\*\*/);
  assert.match(zh, /ml_add\(file="大事记\.md"/);
  assert.match(zh, /不写 block/);
  assert.doesNotMatch(zh, /不用回|不用在对话里答/);
  assert.match(grandAskText('2026-12-08', 'en'), /A lot happened today — pick the one thing/);
});

test('还挂着只报天数，不贴条目正文；补上「新挂着的事」怎么记', () => {
  const info = { file: '超近期.md', title: '还挂着', since: '2026-11-30', days: 8 };
  const text = hangReviewText(info, '2026-12-08', 'zh');
  assert.match(text, /上次改动 11-30，已经 8 天没动/);
  assert.match(text, /新挂着的事 ml_add\(file="超近期\.md", block="还挂着"/);
  assert.match(text, /只放还没了结的/);
  assert.match(text, /ml_delete\(file="超近期\.md", block="还挂着"/);
  assert.match(text, /ml_add\(file="大事记\.md", text="\*\*2026-12-08\*\*/);
  assert.match(text, /ml_block\(action="view"/);
  // 全文不进回执
  assert.doesNotMatch(text, /星邮凭据|压力传感器/);
  assert.match(hangReviewText(info, '2026-12-08', 'en'), /New loose end: ml_add\(file="超近期\.md", block="还挂着"/);
  assert.match(hangReviewText(info, '2026-12-08', 'en'), /8 days ago/);
});

test('还挂着：今天刚动、没账本时的措辞', () => {
  assert.match(
    hangReviewText({ file: '超近期.md', title: '还挂着', since: '2026-12-08', days: 0 }, '2026-12-08', 'zh'),
    /今天刚动过/,
  );
  assert.match(
    hangReviewText({ file: '超近期.md', title: '还挂着', since: null, days: null }, '2026-12-08', 'zh'),
    /从今天开始记/,
  );
});

test('账本：第一次从条目日期起算，没变就沿用，内容一变就重置为今天', () => {
  const entries = ['- **11-30** 讲清的闭环。'];
  const hash = hangFingerprint('还挂着', entries);
  const first = resolveHangSince(hash, null, entries, '2026-12-08');
  assert.deepEqual(first, { since: '2026-11-30', changed: true });

  const same = resolveHangSince(hash, { hash, since: '2026-11-30' }, entries, '2026-12-10');
  assert.deepEqual(same, { since: '2026-11-30', changed: false });

  const changed = resolveHangSince(
    hangFingerprint('还挂着', ['- **12-08** 新的悬着的事。']),
    { hash, since: '2026-11-30' },
    ['- **12-08** 新的悬着的事。'],
    '2026-12-08',
  );
  assert.deepEqual(changed, { since: '2026-12-08', changed: true });

  // 账本坏了（旧 hash 对不上新内容）但条目没日期：从今天开始记，不会给出假日期
  assert.deepEqual(
    resolveHangSince('newhash', { hash: 'old', since: '2026-11-01' }, ['- 没有日期'], '2026-12-08'),
    { since: '2026-12-08', changed: true },
  );
});

test('两个开关默认开，老配置缺键时沿用兜底值，关掉后写回也能读回来', () => {
  const seed = seedSettings(cfg());
  assert.equal(seed.grandAsk, true);
  assert.equal(seed.hangReview, true);
  const off = clampSettings({ grandAsk: false, hangReview: false }, seed);
  assert.equal(off.grandAsk, false);
  assert.equal(off.hangReview, false);
  const kept = clampSettings({ preactivatePerDay: 6 }, off);
  assert.equal(kept.grandAsk, false);
  assert.equal(kept.hangReview, false);
});
