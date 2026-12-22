export function badgeOverload(error: unknown) {
  return error instanceof Error && /D1 DB is overloaded/i.test(error.message);
}

export const badgeDelay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// D1 can reject work for resource usage within a ten-second window,
// independently of the per-invocation query count. Wait in proportion to
// database time to leave capacity for interactive traffic.
export class BadgePressure {
  private overloads = 0;

  constructor(
    private readonly stillOwns: () => Promise<boolean>,
    private readonly delay = badgeDelay,
  ) {}

  async yieldAfter(duration: number, minimum = 0) {
    const ms = Math.max(minimum, Math.ceil(duration * (9 + 4 * this.overloads)));
    if (ms > 0) await this.delay(Math.min(ms, 12_000));
  }

  // Only the two expensive SELECTs use this path. Writes are never replayed.
  async select<T>(statement: Pick<D1PreparedStatement, "all">) {
    for (;;) {
      let result: D1Result<T>;
      try {
        result = await statement.all<T>();
      } catch (error) {
        if (!badgeOverload(error) || this.overloads >= 2) throw error;
        this.overloads++;
        await this.delay(12_000);
        if (!(await this.stillOwns())) throw new Error("Badge refresh ownership changed");
        continue;
      }
      await this.yieldAfter(result.meta.duration, 150);
      return result;
    }
  }
}
