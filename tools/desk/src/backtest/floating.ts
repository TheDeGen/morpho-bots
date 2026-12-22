import type { BlueRateRecord } from '@repo/fixed-income';

const HOUR = 3_600;
const YEAR = 31_536_000;

/** Index of the first Blue observation after `time`. */
const blueIndex = (blue: readonly BlueRateRecord[], time: number) => {
  let low = 0;
  let high = blue.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (blue[middle]!.t <= time) low = middle + 1;
    else high = middle;
  }
  return low;
};

/** Blue's last published yield at `time`, and its average over the `days` before. */
export const floatingAt = (blue: readonly BlueRateRecord[], time: number, days: number) => {
  const end = blueIndex(blue, time);
  const latest = (blue[end - 1] ?? blue[0]!).supplyApy;
  const window = blue.slice(blueIndex(blue, time - days * 24 * HOUR), end);
  const total = window.reduce((sum, point) => sum + point.supplyApy, 0);
  return { latest, average: window.length === 0 ? latest : total / window.length };
};

/** What `capital` earns resting in Blue over a period. */
export const blueBenchmark = (
  blue: readonly BlueRateRecord[],
  { capital, start, end }: { capital: number; start: number; end: number },
) => {
  let value = capital;
  for (let time = start; time < end; time += HOUR) {
    const seconds = Math.min(HOUR, end - time);
    value *= (1 + floatingAt(blue, time, 1).latest) ** (seconds / YEAR);
  }
  return value;
};
