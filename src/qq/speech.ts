const rate = 16000;

// Prefer a quiet 160 ms interval near the end of a window. Overlap only forced cuts.
export function speechRanges(samples: Float32Array) {
  const ranges: {start:number; end:number; overlap:boolean}[] = [];
  let overlap = false;
  for (let start = 0; start < samples.length;) {
    let end = Math.min(start + 10 * rate, samples.length);
    let forced = end < samples.length;
    if (forced) {
      let best = Infinity;
      const radius = 1280;
      for (let i = end - radius; i >= start + 6 * rate; i -= 320) {
        let energy = 0;
        for (let j = i - radius; j < i + radius; j++) energy += samples[j] ** 2;
        if (energy < best && energy < 2 * radius * 0.008 ** 2) {
          best = energy;
          end = i;
          forced = false;
        }
      }
    }
    ranges.push({start, end, overlap});
    start = forced ? end - 8000 : end;
    overlap = forced;
  }
  return ranges;
}

export function joinTranscript(prev: string, next: string, overlap: boolean) {
  if (!next || !prev) return prev || next;
  if (overlap) {
    for (let n = Math.min(12, prev.length, next.length); n >= 2; n--) {
      if (prev.endsWith(next.slice(0,n))) return prev + next.slice(n);
    }
  }
  return prev + ' ' + next;
}
