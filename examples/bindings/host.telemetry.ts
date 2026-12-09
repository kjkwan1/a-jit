import { setTimeout as sleep } from "node:timers/promises";
import * as si from "systeminformation";
import { z } from "zod";
import { stream } from "a-jit";

const GIB = 1024 ** 3;
const round1 = (n: number) => Math.round(n * 10) / 10;
const toGiB = (bytes: number) => round1(bytes / GIB);

export default stream({
  description: "Live CPU, memory and swap usage of the machine running A-JIT",
  external: false,
  input: z.object({
    // The minimum matters: each reading does real work, so 0 would be a busy loop.
    pollIntervalMs: z.number().int().min(1000).max(60_000).default(2000),
  }),
  output: z.object({
    os: z.object({
      hostName: z.string(),
      name: z.string().describe('Such as "Ubuntu"'),
      kernel: z.string(),
      arch: z.string(),
    }),
    cpu: z.object({
      name: z.string().describe("Maker and product name, ready to display"),
      threads: z.number().describe("Logical cores"),
      loadPercent: z.number().describe("How busy the CPU is, 0 to 100"),
      clockGHz: z.number().describe("Current average clock speed"),
    }),
    memory: z.object({
      usedGiB: z.number().describe("In use by programs, excluding cache"),
      totalGiB: z.number(),
      usedPercent: z.number().describe("0 to 100"),
    }),
    swap: z.object({ usedGiB: z.number(), totalGiB: z.number() }),
  }),
  binding: async function* ({ signal }, { pollIntervalMs }) {
    // These don't change while running, so read them once.
    const [os, cpu] = await Promise.all([si.osInfo(), si.cpu()]);

    // A failed reading throws, so the view can show an error instead of stale numbers.
    while (!signal.aborted) {
      const [load, clock, mem] = await Promise.all([
        si.currentLoad(),
        si.cpuCurrentSpeed(),
        si.mem(),
      ]);

      yield {
        os: { hostName: os.hostname, name: os.distro, kernel: os.kernel, arch: os.arch },
        cpu: {
          name: `${cpu.manufacturer} ${cpu.brand}`,
          threads: cpu.cores,
          loadPercent: round1(load.currentLoad),
          clockGHz: clock.avg,
        },
        memory: {
          usedGiB: toGiB(mem.active),
          totalGiB: toGiB(mem.total),
          usedPercent: round1((mem.active / mem.total) * 100),
        },
        swap: { usedGiB: toGiB(mem.swapused), totalGiB: toGiB(mem.swaptotal) },
      };

      try {
        await sleep(pollIntervalMs, undefined, { signal });
      } catch {
        return; // aborted while waiting
      }
    }
  },
});
