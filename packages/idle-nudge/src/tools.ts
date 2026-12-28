/**
 * 任务工具：单工具 `task`，action 分发，避免多占工具候选。
 *
 * 回执是这套工具的命门——它把「下一步做什么」钉死成工具调用，
 * 让模型在说完 ack 之后不把轮停掉。见交接 §十。
 *
 * 说话只在两头（主人安排的任务）：begin 的 ack 是开工前那句，finish 的 summary 是收尾那句。
 * 中间一件件做，next → done → next，不报进度、不说话。自己起的任务全程不说。
 */
import type { ToolDef } from 'cortico/core/types.ts';
import {
  allDone, beginTask, clearTask, completeStep, dropStep, nextStep, readTask, writeTask,
  type StepKind, type TaskState,
} from './tasks.ts';

type Args = Record<string, unknown>;

const str = (args: Args, key: string): string =>
  typeof args[key] === 'string' ? (args[key] as string).trim() : '';

const num = (args: Args, key: string): number =>
  typeof args[key] === 'number' && Number.isFinite(args[key]) ? (args[key] as number) : NaN;

const bool = (args: Args, key: string): boolean | undefined =>
  typeof args[key] === 'boolean' ? (args[key] as boolean) : undefined;

export interface TaskToolOptions {
  /** 任务表落盘路径，如 botDir/data/idle-nudge/task.json。 */
  taskFile: () => string;
  now: () => number;
}

/** 第 N/M 件的一行摘要。 */
function stepLine(state: TaskState): string {
  const next = nextStep(state);
  if (!next) return '（没有未完成的事了）';
  const label: Record<StepKind, string> = { read: '读', write: '写', check: '查', speak: '说' };
  return `第 ${next.index}/${next.total} 件（${label[next.step.kind]}）：${next.step.text}`;
}

/** 全部步骤 + 状态，给 list 和 begin 回执用。 */
function listLines(state: TaskState): string[] {
  return state.steps.map((s, i) => `${s.done ? '✓' : '·'} ${i + 1}. [${s.kind}] ${s.text}`);
}

/**
 * 关键回执：主人安排的任务，begin 之后必须「先说 ack → 同一回复里调 next」。
 * 这条把说话重新定义成开工那一句，而不是一轮的终点；说完后面全是工具调用，中间不说。
 * 自己起的任务没有 ack，直接调 next 开始做。
 */
function beginReceipt(state: TaskState): string {
  const head = state.fromUser
    ? [
      `已记下主人安排的任务「${state.title}」共 ${state.steps.length} 步。`,
      `先用你平时的开口通道说这句：${state.ack}`,
      '说完不要停——在同一个回复里接着调 task(action="next") 取第 1 件。',
      '中间一件件做就行，不用跟人报进度；全部做完才说一句总结。',
    ]
    : [
      `已记下自己起的任务「${state.title}」共 ${state.steps.length} 步。`,
      '这是自己起的事，不用跟人说——直接调 task(action="next") 取第 1 件开始做。',
    ];
  return [...head, '', ...listLines(state)].join('\n');
}

function nextReceipt(state: TaskState): string {
  const next = nextStep(state);
  if (!next) {
    return state.fromUser
      ? `「${state.title}」的步骤都做完了。现在调 task(action="finish", summary="...") 收尾，说一句总结给人。`
      : `「${state.title}」的步骤都做完了。现在调 task(action="finish") 收尾，不用跟人说。`;
  }
  return [
    stepLine(state),
    `做完调 task(action="done") 记完成并取下一件；${state.fromUser ? '中间不用跟人说、不用报进度。' : '全程不用跟人说。'}`,
  ].join('\n');
}

/** done 只记完成、推进一步，不说话；回执跟 nextReceipt 一样把下一件钉死成工具调用。 */
function doneReceipt(state: TaskState): string {
  return [`已记第 ${state.steps.filter((s) => s.done).length} 件完成。`, '', nextReceipt(state)].join('\n');
}

function finishReceipt(state: TaskState, summary: string): string {
  return state.fromUser
    ? `任务「${state.title}」收尾。总结这句用开口通道说给人：${summary}`
    : `任务「${state.title}」收尾。这是自己起的事，不用跟人说。`;
}

function run(args: Args, opts: TaskToolOptions): string {
  const action = str(args, 'action') || 'list';
  const file = opts.taskFile();
  const now = opts.now();
  let state = readTask(file, now);

  if (action === 'begin') {
    const built = beginTask({
      title: str(args, 'title'),
      fromUser: bool(args, 'fromUser'),
      ack: str(args, 'ack'),
      steps: Array.isArray(args.steps) ? (args.steps as Array<{ text: string; kind?: unknown }>) : [],
    }, now);
    if (!built.ok) return `（${built.error}）`;
    if (state && !allDone(state)) {
      return `（已有一件活跃任务「${state.title}」，剩 ${state.steps.filter((s) => !s.done).length} 步没做完。先 finish / drop 收掉它，再 begin 新的。）`;
    }
    writeTask(file, built.value);
    return beginReceipt(built.value);
  }

  if (!state) return '（现在没有活跃任务。有要分步做的事，用 task(action="begin", ...) 建一件。）';

  if (action === 'next') return nextReceipt(state);

  if (action === 'done') {
    const advanced = completeStep(state);
    if (!advanced.ok) return `（${advanced.error}）`;
    writeTask(file, advanced.value);
    return doneReceipt(advanced.value);
  }

  if (action === 'finish') {
    const summary = str(args, 'summary');
    if (state.fromUser && !summary) {
      return '（主人安排的任务要给一句总结（summary）——收尾时说给人听的。自己起的任务不用给。）';
    }
    clearTask(file);
    return finishReceipt(state, summary);
  }

  if (action === 'list') {
    return [`任务「${state.title}」（${state.steps.filter((s) => s.done).length}/${state.steps.length} 步）：`, ...listLines(state), '', stepLine(state)].join('\n');
  }

  if (action === 'drop') {
    const dropped = dropStep(state, num(args, 'index'));
    if (!dropped.ok) return `（${dropped.error}）`;
    writeTask(file, dropped.value);
    return [`已放弃第 ${num(args, 'index')} 件。`, '', nextReceipt(dropped.value)].join('\n');
  }

  return `（不认识的 action：${action}。可用 begin / next / done / finish / list / drop。）`;
}

export const TASK_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'task',
  description: '任务列表：把要分步做的事摆出来，一件件推进，专治「列了计划却只做完第一件就收束」。什么时候用：主人一次交代了好几件事要逐一办；或一件事明显要分好几步（要读写查好几处），尤其你过去会说完一句就停、后面忘做的时候。什么时候不用：只有一步、或你已经熟到不用想的活——直接调工具做，别为它建任务。不用等主人点名说「用工具」——只要上面命中，自己就先 begin；主人交代的事就是 fromUser=true，不需要他额外吩咐。用法：begin 给 title + steps + fromUser；steps 按顺序列，可标 kind（read/write/check/speak，speak 自动排最后）。fromUser=true 再给一句 ack——开工前说这一次、全部做完说一句 summary，中间不用跟人报进度；fromUser=false 是自己起的，全程不用说。之后按回执 next 取第 1 件、做完调 done 记完成并取下一件、全做完调 finish。list 看进度，drop 放弃某件。',
  tags: ['flow'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['begin', 'next', 'done', 'finish', 'list', 'drop'], description: '要做的事。begin=建任务；next=取下一件；done=记完成并取下一件；finish=收尾；list=看进度；drop=放弃某件。' },
      fromUser: { type: 'boolean', description: 'begin 必填：true=主人安排的任务（说 ack 和收尾总结，中间不说）；false=自己起的任务（全程不说）。' },
      title: { type: 'string', description: 'begin 用：任务叫什么。' },
      ack: { type: 'string', description: 'begin 用、fromUser=true 时必填：开工前先说给人的一句，如「好，这就去看看」。不是 step，只说这一次。' },
      steps: {
        type: 'array',
        description: 'begin 用：要做的事，按顺序列。每项 {text, kind?}，kind 取 read / write / check / speak；不填按 check。最多 12 步。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', description: '这一步要做什么。' },
            kind: { type: 'string', enum: ['read', 'write', 'check', 'speak'], description: '类型，决定排序：读→写→查→说话。' },
          },
          required: ['text'],
        },
      },
      summary: { type: 'string', description: 'finish 用、fromUser=true 时必填：收尾时说给人的那句总结。自己起的任务不用。' },
      index: { type: 'integer', minimum: 1, description: 'drop 用：放弃第几件（从 1 数）。' },
    },
    required: ['action'],
  },
};

export function createTaskTools(opts: TaskToolOptions): ToolDef[] {
  return [{ ...TASK_TOOL_DECL, handler: (args: Args) => {
    try {
      return run(args, opts);
    } catch (error) {
      return `（任务工具出错：${error instanceof Error ? error.message : String(error)}）`;
    }
  } }];
}
