import { expect, it } from "vitest";
import { BadgePressure } from "../src/badge-pressure";

const overloaded = () => new Error(
  "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
);

function task(inputs: (number | Error)[], owns = true) {
  const waits: number[] = [];
  let calls = 0, checks = 0;
  const pressure = new BadgePressure(
    async () => { checks++; return owns; },
    async ms => { waits.push(ms); },
  );
  const statement = {
    async all() {
      const item = inputs[calls++];
      if (item instanceof Error) throw item;
      return { results: [{ marker: calls }], meta: { duration: item } };
    },
  } as unknown as D1PreparedStatement;
  return { read: () => pressure.select(statement), waits, pressure, calls: () => calls, checks: () => checks };
}

it("spaces badge discovery, measurements and writes using measured D1 time", async () => {
  const run = task([5, 120, 230]);
  await run.read();
  await run.read();
  await run.pressure.yieldAfter(8);
  await run.read();
  expect(run.waits).toEqual([150, 1080, 72, 2070]);
  expect(run.checks()).toBe(0);
});

it("waits beyond the overload window and rechecks ownership before another read", async () => {
  const run = task([overloaded(), 100, overloaded(), 100, overloaded(), 100]);
  expect((await run.read()).results).toEqual([{ marker: 2 }]);
  expect((await run.read()).results).toEqual([{ marker: 4 }]);
  await expect(run.read()).rejects.toThrow("D1 DB is overloaded");
  expect(run.waits).toEqual([12_000, 1300, 12_000, 1700]);
  expect(run.checks()).toBe(2);
  expect(run.calls()).toBe(5);
});

it("stops after ownership loss or a different error", async () => {
  const inactive = task([overloaded(), 10], false);
  await expect(inactive.read()).rejects.toThrow("ownership changed");
  expect(inactive.calls()).toBe(1);
  const ambiguous = task([new Error("D1 network timeout"), 10]);
  await expect(ambiguous.read()).rejects.toThrow("timeout");
  expect(ambiguous.calls()).toBe(1);
  expect(ambiguous.waits).toEqual([]);
});
