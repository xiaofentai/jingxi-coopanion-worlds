/**
 * `ml_todo` 的纯逻辑：时间参数解析、条目标记、提醒账本。
 *
 * 一条待办就是「还挂着」块里的一行正文；带提醒的那条前面挂一个标记：
 *   - [提醒 2026-12-15T09:00] 交表，别忘
 * 标记之外正文照旧是给自己看的纯文本——召回、目录、压缩读到的还是那一句。
 *
 * 提醒的账单独放 `data/memory-ledger/todo-reminders.json`：
 *   { [id]: { text, at, fingerprint, pushedAt?, expired? } }
 * id 取正文的稳定短哈希；正文一改指纹就对不上，提醒作废——不能让改过的句子还按老时间响。
 *
 * 为什么账不写进正文（§0.13 第一条）：写进去就成了另一套判据，还会被压缩、召回当内容读。
 * 为什么要落盘：宿主重启时 World 会重新构造，内存定时器全丢；账在盘上才能重建（用户明确要的）。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 提醒标记：`[提醒 …]` 待响、`[已提醒 …]` 响过。
 *
 * 两种都要认——响过之后正文标记会翻成「已提醒」，但 id 按去掉标记后的正文算，
 * 所以身份不变、账本还对得上；重启时看到「已提醒」就知道别再设定时器。
 */
const MARK = /^\[(已提醒|提醒) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\]\s*/;

export interface Reminder {
  /** `YYYY-MM-DDTHH:mm`，本地时间（配置时区）。 */
  at: string;
  /** 去掉标记后的正文，用来核对条目有没有被改。 */
  text: string;
  fingerprint: string;
  pushedAt?: string;
  expired?: boolean;
}

export type ReminderStore = Record<string, Reminder>;

/** 提醒最多排到多少天以后：太远的提醒一定会漂，直接拒。 */
export const MAX_AHEAD_DAYS = 30;

/** 正文的稳定 id：同一句话重启后还是同一个键。 */
export function todoId(text: string): string {
  return createHash('sha256').update(text.trim()).digest('hex').slice(0, 12);
}

export function fingerprint(text: string): string {
  return createHash('sha256').update(text.trim()).digest('hex');
}

/** 把正文变成带标记的条目；没有提醒就原样返回。 */
export function todoEntry(text: string, at: string | null): string {
  return at ? `[提醒 ${at}] ${text}` : text;
}

/** 提醒响过后，把标记翻成「已提醒」——正文一个字不动，id 不变。 */
export function firedEntry(entry: string): string {
  return entry.replace(/^\[提醒 (\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\]/, '[已提醒 $1]');
}

/** 从条目正文里拆出标记；没有标记时 at 为 null、text 原样。fired 表示已经响过。 */
export function parseTodoEntry(entry: string): { text: string; at: string | null; fired: boolean } {
  const clean = entry.replace(/^-\s+/, '');
  const hit = MARK.exec(clean);
  return hit
    ? { text: clean.slice(hit[0].length), at: hit[2], fired: hit[1] === '已提醒' }
    : { text: clean, at: null, fired: false };
}

/** 本地时间 `YYYY-MM-DDTHH:mm` → UTC 毫秒。用字符串拼 Date，别让 `new Date(str)` 当 UTC 解析。 */
export function reminderTime(at: string, offsetMinutes = 0): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(at);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m;
  const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi) - offsetMinutes);
  return Number.isFinite(ms) ? ms : null;
}

export type TimeParse =
  | { ok: true; at: string }
  | { ok: false; error: string };

/**
 * 解析时间参数。两种写法：
 *   at = "2026-12-15T09:00"（绝对，本地时间）
 *   in = "30m" / "2h" / "3d"（相对，当场算成绝对）
 * 都拒绝模糊说法和超过 30 天的排期。now 传 UTC 毫秒，tzOffsetMinutes 是本地相对 UTC 的分钟数。
 */
export function parseReminderTime(
  atArg: string,
  inArg: string,
  now: number,
  tzOffsetMinutes: number,
  todayLocal: string,
): TimeParse {
  if (atArg && inArg) return { ok: false, error: 'at 和 in 只能给一个。' };
  if (atArg) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(atArg)) {
      return { ok: false, error: `at 要写全 \`YYYY-MM-DDTHH:mm\`，比如 \`${todayLocal}T09:00\`；「${atArg}」认不出。` };
    }
    const target = reminderTime(atArg, tzOffsetMinutes);
    if (target === null || target < now - 60_000) return { ok: false, error: '提醒时间已经过去了，换一个未来的时间。' };
    if (target > now + MAX_AHEAD_DAYS * 86_400_000) {
      return { ok: false, error: `提醒最多排 ${MAX_AHEAD_DAYS} 天以后；再远一定会漂，到时候再设。` };
    }
    return { ok: true, at: atArg };
  }
  if (inArg) {
    const m = /^(\d+)(m|h|d)$/.exec(inArg.trim().toLowerCase());
    if (!m) return { ok: false, error: 'in 只认 `30m` / `2h` / `3d` 这种写法；「明天下午」机器算不准，请给具体时间。' };
    const unit = m[2] === 'm' ? 60_000 : m[2] === 'h' ? 3_600_000 : 86_400_000;
    const delta = Number(m[1]) * unit;
    if (!delta || delta > MAX_AHEAD_DAYS * 86_400_000) {
      return { ok: false, error: `in 最多 ${MAX_AHEAD_DAYS}d；再远一定会漂，到时候再设。` };
    }
    // 把 UTC 时刻转成本地墙上时间再写进标记：本地 = UTC + 时区偏移（东八区 +480）
    const local = new Date(now + delta + tzOffsetMinutes * 60_000);
    const two = (n: number) => String(n).padStart(2, '0');
    const at = `${local.getUTCFullYear()}-${two(local.getUTCMonth() + 1)}-${two(local.getUTCDate())}T${two(local.getUTCHours())}:${two(local.getUTCMinutes())}`;
    return { ok: true, at };
  }
  return { ok: true, at: '' };
}

/** 账本路径，和 recall.jsonl / hang-state.json 同一个目录。 */
export const remindersPath = (botDir: string): string =>
  join(botDir, 'data', 'memory-ledger', 'todo-reminders.json');

/** 读账本；文件不在或坏了就当空账——工具不该因为账本坏掉而拒绝记账。 */
export function readReminders(botDir: string): ReminderStore {
  try {
    const raw = JSON.parse(readFileSync(remindersPath(botDir), 'utf8')) as ReminderStore;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** 整份写回，临时文件再改名——中途崩了不会留下半份账本。 */
export function writeReminders(botDir: string, store: ReminderStore): void {
  const file = remindersPath(botDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

/** 到点推过就记一笔，重启后不再重复推。 */
export function markPushed(store: ReminderStore, id: string, at: string): void {
  const item = store[id];
  if (item) store[id] = { ...item, pushedAt: at };
}

/** 启动时发现已经过期的，标记但不推——补一条晚几天的提醒只会添乱。 */
export function markExpired(store: ReminderStore, id: string): void {
  const item = store[id];
  if (item) store[id] = { ...item, expired: true };
}

/** `ml_check` / `view` 用的统计。 */
export function reminderStatus(store: ReminderStore): { total: number; pending: number; expired: number; next: string | null } {
  const items = Object.values(store);
  const pending = items.filter((item) => !item.pushedAt && !item.expired);
  const expired = items.filter((item) => item.expired);
  const next = pending.map((item) => item.at).sort()[0] ?? null;
  return { total: items.length, pending: pending.length, expired: expired.length, next };
}

/** 账本里有、但正文已经被改掉或删掉的条目：报账时挑出来，别静默留着。 */
export function staleIds(store: ReminderStore, entries: readonly string[]): string[] {
  const live = new Set(entries.map((entry) => {
    const { text } = parseTodoEntry(entry);
    return todoId(text);
  }));
  return Object.keys(store).filter((id) => !live.has(id));
}
