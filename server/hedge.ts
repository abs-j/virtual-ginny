/**
 * Hedged streaming: if a request has produced nothing after `delayMs`, send an
 * identical second one and continue with whichever answers first. This trades
 * a little cost for far fewer long silences (provider stalls of 2 s or more).
 */
export async function* hedged<T>(open: (signal: AbortSignal) => AsyncIterable<T>, delayMs: number, outer?: AbortSignal): AsyncGenerator<T> {
  const runs: { it: AsyncIterator<T>; ac: AbortController; first: Promise<{ run: number; r?: IteratorResult<T>; error?: unknown }> }[] = [];
  const start = () => {
    const ac = new AbortController();
    const run = runs.length;
    const it = open(outer ? AbortSignal.any([outer, ac.signal]) : ac.signal)[Symbol.asyncIterator]();
    runs.push({ it, ac, first: it.next().then((r) => ({ run, r }), (error) => ({ run, error })) });
  };
  let winner = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    start();
    const slow = new Promise<null>((res) => { timer = setTimeout(() => res(null), delayMs); });
    let got = await Promise.race([runs[0].first, slow]);
    if (got === null) {
      start();
      got = await Promise.race(runs.map((r) => r.first));
      // one failed: the other may still succeed
      if (got.error !== undefined) got = await runs[1 - got.run].first;
    }
    if (got.error !== undefined) throw got.error;
    winner = got.run;
    runs.forEach((r, i) => { if (i !== winner) r.ac.abort(); });
    let r = got.r!;
    while (!r.done) { yield r.value; r = await runs[winner].it.next(); }
  } finally {
    clearTimeout(timer);
    for (const r of runs) r.ac.abort();
  }
}
