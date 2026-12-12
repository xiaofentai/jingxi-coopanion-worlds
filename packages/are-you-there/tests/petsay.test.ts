import { describe, expect, it } from 'vitest';
import { findPetSayCalls } from '../src/petsay.ts';

const NOW = Date.parse('2026-12-12T12:00:00+08:00');
const at = (offsetMs: number) => new Date(NOW - offsetMs).toISOString();

const row = (item: Record<string, unknown>, ts: string) => JSON.stringify({ item, context: { ts } });
const say = (script: string, offsetMs = 1000) => row({
  type: 'function_call',
  name: 'pet_say',
  arguments: JSON.stringify({ script }),
}, at(offsetMs));

describe('findPetSayCalls', () => {
  it('只认新鲜的 pet_say，不把人发的消息算进去', () => {
    const lines = [
      row({ type: 'message', name: 'pet_say' }, at(1000)),
      say('第一句', 1000),
      row({ type: 'function_call', name: 'ml_note', arguments: '{"text":"x"}' }, at(900)),
      say('第二句', 800),
      say('太久之前', 10 * 60_000),
    ];
    const scan = findPetSayCalls(lines, 0, NOW);
    expect(scan.hits.map((hit) => hit.script)).toEqual(['第一句', '第二句']);
    expect(scan.nextLine).toBe(lines.length);
  });

  it('从游标之后接着读，之前的不会重复报', () => {
    const lines = [say('旧的', 1000), say('新的', 500)];
    const first = findPetSayCalls(lines.slice(0, 1), 0, NOW);
    expect(first.hits.map((hit) => hit.script)).toEqual(['旧的']);
    const second = findPetSayCalls(lines, first.nextLine, NOW);
    expect(second.hits.map((hit) => hit.script)).toEqual(['新的']);
  });

  it('最后一行还没写完时留着，下一次再读', () => {
    const partial = '{"item":{"type":"function_call","name":"pet_say"';
    const scan = findPetSayCalls([say('完整的', 1000), partial], 0, NOW);
    expect(scan.hits.map((hit) => hit.script)).toEqual(['完整的']);
    expect(scan.nextLine).toBe(1);
  });

  it('末尾换行留下的空行不算读过，下一句追加进来还能扫到', () => {
    const before = [say('先前的', 2000), ''];
    const cursor = findPetSayCalls(before, 0, NOW).nextLine;
    expect(cursor).toBe(1);

    const after = [say('先前的', 2000), say('刚追加的', 500), ''];
    expect(findPetSayCalls(after, cursor, NOW).hits.map((hit) => hit.script)).toEqual(['刚追加的']);
  });

  it('arguments 是对象或字符串都能读，坏行不打断', () => {
    const lines = [
      'not json',
      row({ type: 'function_call', name: 'pet_say', arguments: { script: '对象形式' } }, at(1000)),
      row({ type: 'function_call', name: 'pet_say', arguments: 'bad json' }, at(900)),
    ];
    const scan = findPetSayCalls(lines, 0, NOW);
    expect(scan.hits.map((hit) => hit.script)).toEqual(['对象形式', '']);
    expect(scan.nextLine).toBe(lines.length);
  });
});
