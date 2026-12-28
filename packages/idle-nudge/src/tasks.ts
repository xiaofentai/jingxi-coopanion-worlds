/**
 * 任务列表：把一个多步计划外化，让模型一件一件推进。
 *
 * 起因（2026-12-09）：她思考里列了「先打招呼、再整理记忆」，但招呼说完就收束了轮，
 * 后面的事全没做。查证发现不是忘了，是「对外说话」被当成一轮的终点。
 * 解法不是教她「说完别停」，而是给一个工具：把计划存下来，回执把下一步钉死成工具调用。
 *
 * 说话的规矩（按 2026-12-19 主人定的）：只有「主人安排的任务」才说两句——
 * 开工前一句（ack）、收尾一句（summary）；中间一件件做，不报进度。
 * 自己起的任务全程不说。所以 TaskState 带 fromUser，begin 时必填。
 *
 * 这里只放纯逻辑（排序、状态机）和落盘读写；工具声明 / World 接线在 tools.ts / world.ts。
 * 排序把 speak 放最后——说话是最后一步时，没有后续任务会被丢掉。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 一步的类型，决定排序优先级。缺省按提交顺序。 */
export type StepKind = 'read' | 'write' | 'check' | 'speak';

export const STEP_KINDS: readonly StepKind[] = ['read', 'write', 'check', 'speak'];

/** 排序优先级：读 → 写 → 查 → 说话。speak 最后，避免说话后收束轮丢掉后续。 */
const ORDER: Record<StepKind, number> = { read: 0, write: 1, check: 2, speak: 3 };

export interface TaskStep {
  text: string;
  kind: StepKind;
  done: boolean;
}

export interface TaskState {
  title: string;
  /** 是不是主人安排的任务。true＝开头说一句 ack、收尾说一句 summary；false＝全程不说。 */
  fromUser: boolean;
  /** 收到任务时先说给人的那句（不是 step，排在所有 step 之前）。仅 fromUser 时说。 */
  ack: string;
  steps: TaskStep[];
  /** 创建时刻（毫秒）。超过 TTL 自动作废。 */
  createdAt: number;
}

/** 活跃任务超过 24 小时未完成就作废，避免陈年任务卡住新任务。 */
export const TASK_TTL_MS = 24 * 60 * 60 * 1000;

/** 一次最多几步：防止模型把流水账全塞进来。 */
export const MAX_STEPS = 12;

const isKind = (value: unknown): value is StepKind =>
  typeof value === 'string' && (STEP_KINDS as readonly string[]).includes(value);

/**
 * 按 kind 稳定排序。同 kind 保持提交顺序；非法 kind 当 read 之外的缺省——
 * 缺省用 'check'（中间档），不猜成 speak，避免误把动作压到最后。
 */
export function sortSteps(raw: readonly { text: string; kind?: unknown }[]): TaskStep[] {
  const numbered = raw.map((item, index) => ({
    step: {
      text: item.text,
      kind: isKind(item.kind) ? item.kind : ('check' as StepKind),
      done: false,
    } as TaskStep,
    index,
  }));
  numbered.sort((a, b) => ORDER[a.step.kind] - ORDER[b.step.kind] || a.index - b.index);
  return numbered.map((item) => item.step);
}

export interface BeginInput {
  title: string;
  /** 主人安排的（true）才说 ack / summary；自己起的（false）全程不说。必填，逼模型先分清。 */
  fromUser?: boolean;
  ack: string;
  steps: readonly { text: string; kind?: unknown }[];
}

export type ActionResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** 建一个任务。校验非空、步数上限；主人安排的必须有 ack，自己起的不要 ack。 */
export function beginTask(input: BeginInput, now: number): ActionResult<TaskState> {
  const title = input.title.trim();
  const ack = input.ack.trim();
  if (!title) return { ok: false, error: '要说清任务叫什么（title）。' };
  if (typeof input.fromUser !== 'boolean') {
    return { ok: false, error: '要说清是不是主人安排的任务（fromUser: true / false）——这句话决定要不要跟人报进度。' };
  }
  if (input.fromUser && !ack) {
    return { ok: false, error: '主人安排的任务要先说一句回应（ack）——「好，这就去看看」这种；这句是开工前给人听的，不能空。' };
  }
  const texts = input.steps.map((s) => (typeof s.text === 'string' ? s.text.trim() : ''));
  if (texts.some((t) => !t)) return { ok: false, error: '每一步都要有内容（text）。' };
  if (texts.length === 0) return { ok: false, error: '至少给一步（steps）。只有一句回应的事，用开口工具说完就行，不用建任务。' };
  if (texts.length > MAX_STEPS) return { ok: false, error: `一次最多 ${MAX_STEPS} 步；多了拆成两个任务。` };
  return {
    ok: true,
    value: {
      title,
      fromUser: input.fromUser,
      ack,
      steps: sortSteps(input.steps),
      createdAt: now,
    },
  };
}

/** 下一件未完成的事。全部完成返回 null。 */
export function nextStep(state: TaskState): { step: TaskStep; index: number; total: number } | null {
  const index = state.steps.findIndex((s) => !s.done);
  if (index < 0) return null;
  return { step: state.steps[index]!, index: index + 1, total: state.steps.length };
}

/** 标记当前件完成、推进。没有未完成件时报错。 */
export function completeStep(state: TaskState): ActionResult<TaskState> {
  const index = state.steps.findIndex((s) => !s.done);
  if (index < 0) return { ok: false, error: '没有未完成的事了——该用 finish 收尾了。' };
  const steps = state.steps.map((s, i) => (i === index ? { ...s, done: true } : s));
  return { ok: true, value: { ...state, steps } };
}

/** 放弃某件（按 1 起的序号）。 */
export function dropStep(state: TaskState, oneBased: number): ActionResult<TaskState> {
  const index = oneBased - 1;
  if (!Number.isInteger(index) || index < 0 || index >= state.steps.length) {
    return { ok: false, error: `序号要在 1–${state.steps.length} 之间。` };
  }
  if (state.steps[index]!.done) return { ok: false, error: `第 ${oneBased} 件已经做完了。` };
  const steps = state.steps.map((s, i) => (i === index ? { ...s, done: true } : s));
  return { ok: true, value: { ...state, steps } };
}

export function allDone(state: TaskState): boolean {
  return state.steps.every((s) => s.done);
}

export function isExpired(state: TaskState, now: number): boolean {
  return now - state.createdAt > TASK_TTL_MS;
}

/** 落盘的 JSON 形状——只存必要字段，读回来再校验。 */
interface Stored {
  title: string;
  /** 0.4.0 的任务表没这个键；老文件按 true 处理（那时一律会说话）。 */
  fromUser?: boolean;
  ack: string;
  steps: Array<{ text: string; kind: string; done: boolean }>;
  createdAt: number;
}

/** 读任务表。坏文件 / 过期任务都当没有，不重建坏文件（同 settings 的规矩）。 */
export function readTask(file: string, now: number): TaskState | null {
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Stored;
    if (typeof raw.title !== 'string' || typeof raw.ack !== 'string'
      || !Array.isArray(raw.steps) || typeof raw.createdAt !== 'number') return null;
    const state: TaskState = {
      title: raw.title,
      fromUser: typeof raw.fromUser === 'boolean' ? raw.fromUser : true,
      ack: raw.ack,
      createdAt: raw.createdAt,
      steps: raw.steps.map((s) => ({
        text: String(s.text),
        kind: isKind(s.kind) ? s.kind : ('check' as StepKind),
        done: s.done === true,
      })),
    };
    return isExpired(state, now) ? null : state;
  } catch {
    return null;
  }
}

/** 原子写：临时文件 + 改名。写失败留旧文件不动。 */
export function writeTask(file: string, state: TaskState): void {
  mkdirSync(dirname(file), { recursive: true });
  const stored: Stored = {
    title: state.title,
    fromUser: state.fromUser,
    ack: state.ack,
    createdAt: state.createdAt,
    steps: state.steps.map((s) => ({ text: s.text, kind: s.kind, done: s.done })),
  };
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

/** 删掉任务表（finish 后调用；文件不在也不报错）。 */
export function clearTask(file: string): void {
  try {
    if (existsSync(file)) renameSync(file, `${file}.done`);
  } catch {
    // 留底失败不影响这次收尾
  }
}
