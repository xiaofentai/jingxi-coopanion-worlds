/**
 * 两条挂在 `ml_check` 回执里的提醒：问一句大事记，报一句「还挂着」多久没动。
 *
 * 为什么不写进提示词（交接 §0.9）：提示词管不住动作，工具回执能。
 * 她几乎只在整理记忆时跑 `ml_check`——那时她在场、手上有工具，回执里的话才会被当回事。
 *
 * 为什么不做定时推事件：试过 flush 轮边界，那条和预激活的「不用回这条」拼在一起进上下文，
 * 她把两段都当成只读通知，一个动作都没做。回执里没有这层歧义。
 *
 * 为什么「还挂着」只报天数、不贴全文：全文 880 字贴进回执，她读的是流水账，不是"这块该清了"。
 * 要看全文她自己 `ml_block(view)`——那是搬运时的按需动作，不是体检的固定部分（§11.16）。
 *
 * 这里是纯函数：文案、指纹、日期推断。状态文件的读写在 world.ts。
 */
import { createHash } from 'node:crypto';
import type { TextLanguage } from './text.ts';
import type { Block } from './parse.ts';

/** `超近期.md` 里没有日期的那块；名字可能改过，先按「还挂着」找，再退到第一块特殊块。 */
export function findHangBlock(blocks: readonly Block[]): Block | null {
  return blocks.find((block) => block.kind === 'special' && block.title.includes('还挂着'))
    ?? blocks.find((block) => block.kind === 'special')
    ?? null;
}

/**
 * 块的指纹：标题 + 全部条目正文。
 *
 * 只认内容，不认文件 mtime——超近期.md 每天写流水，mtime 永远是今天，
 * 但「还挂着」那块可能十天没动。这正是要报的那个数。
 */
export function hangFingerprint(title: string, entries: readonly string[]): string {
  return createHash('sha256').update(`${title}\n${entries.join('\n')}`).digest('hex');
}

/**
 * 第一次记账时，从条目里最大的日期推一个起点。
 *
 * 条目里的日期是「那件事哪天发生的」，不是写进去的那天——所以这只是初值，
 * 之后每变一次就记一次真实日期。没有日期就返回 null，文案改成「从今天开始记」。
 */
export function guessSince(entries: readonly string[], today: string): string | null {
  const year = Number(today.slice(0, 4));
  let best: string | null = null;
  for (const entry of entries) {
    const full = /(\d{4})-(\d{2})-(\d{2})/.exec(entry);
    if (full) {
      const day = `${full[1]}-${full[2]}-${full[3]}`;
      if (!best || day > best) best = day;
      continue;
    }
    const short = /(?:^|[^\d])(\d{2})-(\d{2})(?!\d)/.exec(entry);
    if (short) {
      // 和 parse.ts 同一条跨年口径：先按今年补，落在半年以外的未来才退回去年
      let y = year;
      const candidate = `${y}-${short[1]}-${short[2]}`;
      if (candidate > today) {
        const sixMonths = Date.parse(today) + 183 * 86_400_000;
        if (Date.parse(candidate) > sixMonths) y -= 1;
      }
      const day = `${y}-${short[1]}-${short[2]}`;
      if (!best || day > best) best = day;
    }
  }
  return best;
}

/**
 * 账本的判据（纯函数）：指纹没变就沿用旧日期；变了就重置。
 *
 * 第一次（没有旧记录）用条目里的日期推起点——「还挂着」的条目自带日期，
 * 正好能给出「上次改动 11-30」这种能用的数，不用等她改过一次才开始记。
 */
export function resolveHangSince(
  fingerprint: string,
  previous: { hash: string; since: string } | null,
  entries: readonly string[],
  today: string,
): { since: string | null; changed: boolean } {
  if (previous && previous.hash === fingerprint) return { since: previous.since, changed: false };
  const since = previous ? today : (guessSince(entries, today) ?? today);
  return { since, changed: true };
}

/**
 * 大事记那一问。带上可照抄的写法，省得她记不得 `ml_add` 的参数。
 *
 * 用「今天」不用「这几天」：这段挂在 `ml_check` 回执里，她每天整理都会看到一次；
 * 说「这几天」等于暗示可以攒着。改成指令式「挑一件」——把判断从「要不要」变成「哪一件」。
 */
export function grandAskText(day: string, language: TextLanguage): string {
  if (language === 'en') {
    return `A lot happened today — pick the one thing most worth keeping for good and write it to 大事记: \`ml_add(file="大事记.md", text="**${day}**：…")\` — no \`block\`, put the full date in the entry. Only the one that's worth keeping; don't copy the day's running log in.`;
  }
  return `今天发生不少事，挑一件最值得留久的写进大事记：\`ml_add(file="大事记.md", text="**${day}**：…")\`，不写 block、日期写全年月日。只写够格的那件，不要把流水账搬进来。`;
}

export interface HangNotice {
  file: string;
  title: string;
  /** 自哪天起没变；null = 第一次记，还不知道。 */
  since: string | null;
  /** 距今天几天；null = 不知道。 */
  days: number | null;
}

/** 「还挂着」那一段：多久没动 + 怎么做，不给全文。 */
export function hangReviewText(info: HangNotice, day: string, language: TextLanguage): string {
  const short = info.since?.slice(5) ?? '';
  let age: string;
  if (language === 'en') {
    age = info.days === null
      ? 'no change recorded yet (tracking from today)'
      : info.days === 0
        ? 'changed today'
        : `last changed ${short} (${info.days} days ago)`;
  } else {
    age = info.days === null
      ? '还没记过改动日期，从今天开始记'
      : info.days === 0
        ? '今天刚动过'
        : `上次改动 ${short}，已经 ${info.days} 天没动`;
  }
  const act = language === 'en'
    ? `New loose end: ml_add(file="${info.file}", block="${info.title}", text="…waiting on who / what") — only unresolved things about you, not settled ones. Settled: ml_delete(file="${info.file}", block="${info.title}", old="a short piece of it"); worth keeping for good: ml_add(file="大事记.md", text="**${day}**：…"); still open: leave it. Full text: ml_block(action="view", file="${info.file}", block="${info.title}").`
    : `新挂着的事 ml_add(file="${info.file}", block="${info.title}", text="…（等谁做什么）")——只放还没了结的，了结的别记进来；了结的 ml_delete(file="${info.file}", block="${info.title}", old="那一条的一小段")；值得留久的 ml_add(file="大事记.md", text="**${day}**：…")；还悬着的留下。全文用 ml_block(action="view", file="${info.file}", block="${info.title}") 看，不用读整份文件。`;
  return language === 'en'
    ? `"还挂着" ${age}. ${act}`
    : `「还挂着」${age}。${act}`;
}
