import { describe, expect, it } from 'vitest';
import { hedged } from '../server/hedge';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const collect = async <T>(g: AsyncIterable<T>) => { const out: T[] = []; for await (const x of g) out.push(x); return out; };

describe('hedged requests', () => {
  it('sends one request when the first is quick', async () => {
    let n = 0;
    expect(await collect(hedged(async function* () { n++; yield 1; await wait(40); yield 2; }, 20))).toEqual([1, 2]);
    expect(n).toBe(1);
  });
  it('uses the backup when the first stalls, and cancels the first', async () => {
    let n = 0; const signals: AbortSignal[] = [];
    expect(await collect(hedged(async function* (s) { signals.push(s); const me = ++n; await wait(me === 1 ? 200 : 5); yield me; }, 20))).toEqual([2]);
    expect(signals[0].aborted).toBe(true);
  });
  it('survives a failing first request once the backup has started', async () => {
    let n = 0;
    expect(await collect(hedged(async function* () { const me = ++n; await wait(me === 1 ? 30 : 60); if (me === 1) throw new Error('down'); yield me; }, 10))).toEqual([2]);
  });
  it('reports an error when everything fails', async () => {
    await expect(collect(hedged(async function* (): AsyncGenerator<number> { throw new Error('down'); }, 10))).rejects.toThrow('down');
  });
  it('cancels the request when the reader stops early', async () => {
    let sig: AbortSignal | undefined;
    for await (const _ of hedged(async function* (s) { sig = s; yield 1; yield 2; }, 50)) break;
    expect(sig?.aborted).toBe(true);
  });
});
