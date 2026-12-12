/**
 * 从会话日志里认出桌宠自己说的那句（`pet_say`）。
 *
 * 事件库里只有「人发给桌宠」的消息（`desktop-pet.message`），桌宠自己的气泡是模型工具调用，
 * 只落在 `session-main.jsonl`。所以这里读日志，不看事件库。宿主在一轮结束时调 `onTurnEnded()`，
 * 那正是刚说完话的时刻；轮询只作兜底，免得某个宿主版本漏调钩子。
 *
 * 纯函数：不碰时钟、不碰磁盘、不记状态，调用方负责游标与冷却。
 */

/** 日志行里只取这几项，别让整份日志的形状绑住这里。 */
interface LogRow {
  item?: {
    type?: unknown;
    name?: unknown;
    arguments?: unknown;
  };
  context?: { ts?: unknown };
}

export interface PetSayHit {
  /** `context.ts`，毫秒。 */
  at: number;
  /** `arguments.script`，截短后只用于说明，不作为判定依据。 */
  script: string;
}

export interface PetSayScan {
  /** 下次从第几行开始；文件末尾那行可能还没写完，会留到下次再读。 */
  nextLine: number;
  hits: PetSayHit[];
}

/** 比这更老的调用不提醒：日志重写或换 run 时不拿旧账来说事。 */
export const PET_SAY_FRESH_MS = 2 * 60_000;

/** 未来时间戳（时钟漂移）超过一分钟就当坏数据。 */
const FUTURE_SKEW_MS = 60_000;

const SCRIPT_MAX = 200;

function parseArgs(raw: unknown): Record<string, unknown> | null {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string') return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * 扫 `fromLine` 之后的新行，找出新鲜的 `pet_say`。
 *
 * 坏行跳过但游标照进；只有最后一行解析失败才停住游标，等宿主把它写完。
 * 这样半行不会被吞掉，也不会每次都从同一个坏行重扫。
 */
export function findPetSayCalls(
  lines: readonly string[],
  fromLine: number,
  now: number,
  freshMs = PET_SAY_FRESH_MS,
): PetSayScan {
  const hits: PetSayHit[] = [];
  let nextLine = Math.max(0, fromLine);
  for (let i = nextLine; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) {
      // 文件末尾那一行空串是换行符留下的，下一句就写在它后面，游标不能越过它
      if (i < lines.length - 1) nextLine = i + 1;
      continue;
    }
    let row: LogRow;
    try {
      row = JSON.parse(line) as LogRow;
    } catch {
      if (i < lines.length - 1) nextLine = i + 1;
      continue;
    }
    nextLine = i + 1;
    const item = row?.item;
    if (item?.type !== 'function_call' || item.name !== 'pet_say') continue;
    const at = typeof row.context?.ts === 'string' ? Date.parse(row.context.ts) : NaN;
    if (!Number.isFinite(at) || now - at > freshMs || at - now > FUTURE_SKEW_MS) continue;
    const args = parseArgs(item.arguments);
    const script = typeof args?.script === 'string' ? args.script.trim().slice(0, SCRIPT_MAX) : '';
    hits.push({ at, script });
  }
  return { nextLine, hits };
}
