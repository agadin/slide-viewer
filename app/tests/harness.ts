/**
 * Tiny test runner in Micro Speed Grader's style: PASS/FAIL lines, exit code 1 on any failure.
 *   test("name", () => { ok(cond, "what should hold"); });   // async functions are fine too
 * Each feature has its own tests/<feature>.test.ts (owned by that builder) imported by logic.test.ts.
 */
import path from "node:path";

let fails = 0;
let passes = 0;
export const ok = (c: unknown, m: string) => {
  console.log(`${c ? "PASS" : "FAIL"} ${m}`);
  if (c) passes++;
  else fails++;
};
export const eq = (a: unknown, b: unknown, m: string) => {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  ok(sa === sb, sa === sb ? m : `${m} (got ${sa}, want ${sb})`);
};
export const near = (a: number, b: number, eps: number, m: string) => ok(Math.abs(a - b) <= eps, `${m} (${a} ≈ ${b})`);

/** the test-data folder (npm run test:logic passes ../test-data); may not exist on CI */
export const dataDir = path.resolve(process.argv[2] ?? "../test-data");

const tests: { name: string; fn: () => unknown }[] = [];
export const test = (name: string, fn: () => unknown) => void tests.push({ name, fn });

/** seconds a single test may take (the slowest normally needs a few) */
const LIMIT = Number(process.env.TEST_LIMIT_S) || 300;
/** tell tests/run-logic.mjs what is running; it stops us if we get stuck where the timer below can't fire */
const progress = (doing: string) => void process.send?.(doing);

export async function run() {
  for (const t of tests) {
    console.log(`# ${t.name}`);
    progress(`test "${t.name}"`);
    const timer = setTimeout(() => {
      console.error(`\nSTUCK: test "${t.name}" didn't finish in ${LIMIT} s. Still active: ${process.getActiveResourcesInfo().join(", ") || "nothing"}`);
      process.exit(1);
    }, LIMIT * 1000);
    timer.unref(); // a test waiting for nothing at all still ends the process at once (exit code 13)
    try {
      await t.fn();
    } catch (e) {
      ok(false, `${t.name} threw: ${e instanceof Error ? e.stack : e}`);
    }
    clearTimeout(timer);
  }
  console.log(`\n${passes} passed, ${fails} failed`);
  progress("all tests ran; waiting for node to exit");
  process.exit(fails ? 1 : 0);
}
