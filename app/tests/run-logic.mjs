// npm run test:logic: bundles tests/logic.test.ts, then runs it with node. A step that gets stuck is reported and
// stopped, and the run fails. This has to be a second process: a test waiting in execFileSync or spawnSync (or node
// stuck while exiting) blocks its own timers, so only someone outside can notice. tests/harness.ts says which test
// has started; each one gets the full limit.
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

const app = path.dirname(import.meta.dirname);
const out = "tests/.out/logic.test.mjs";
/** seconds for the bundling, for each test and for the exit. All of them together normally take about 10. */
const LIMIT = Number(process.env.TEST_LIMIT_S) || 300;
/** harness.ts reports first when it can (it knows more): give it time to */
const GRACE = 10;

/** the child and everything it started, as `ps` lines (macOS and Linux) */
function processTree(root) {
  try {
    const lines = execFileSync("ps", ["-A", "-o", "pid=,ppid=,stat=,time=,etime=,args="], { encoding: "utf8", timeout: 30_000 }).split("\n");
    const ids = new Set([root]);
    const tree = [];
    // parents can be listed after their children, so go round until nothing is added
    for (let before = -1; before !== tree.length; ) {
      before = tree.length;
      for (const l of lines) {
        const [pid, ppid] = l.trim().split(/\s+/).map(Number);
        if ((pid === root || ids.has(ppid)) && !tree.some((p) => p.pid === pid)) {
          ids.add(pid);
          tree.push({ pid, line: l.slice(0, 200) });
        }
      }
    }
    return tree;
  } catch {
    return [];
  }
}

function step(name, args) {
  return new Promise((resolve) => {
    let doing = name, timer;
    const child = spawn(process.execPath, args, { cwd: app, stdio: ["inherit", "inherit", "inherit", "ipc"] });
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(stuck, (LIMIT + GRACE) * 1000);
    };
    const stuck = () => {
      console.error(`\nSTUCK: ${doing}: nothing happened for ${LIMIT + GRACE} s. Stopping it.`);
      const tree = process.platform === "win32" ? [] : processTree(child.pid);
      if (tree.length) console.error(`  pid, parent, state, CPU time, age, command:\n${tree.map((p) => `  ${p.line}`).join("\n")}`);
      for (const { pid } of tree.reverse()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      child.kill("SIGKILL");
      process.exit(1);
    };
    child.on("message", (m) => {
      doing = String(m);
      wait();
    });
    child.on("error", (e) => {
      console.error(`${name}: ${e.message}`);
      process.exit(1);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (code) console.error(`(exit code ${code}; last step: ${doing})`);
      if (signal) console.error(`(stopped by ${signal}; last step: ${doing})`);
      resolve(code ?? 1);
    });
    wait();
  });
}

const code =
  (await step("bundling the tests with rolldown", [
    "node_modules/rolldown/bin/cli.mjs", "tests/logic.test.ts", "--module-types", ".css=empty",
    "--platform", "node", "--format", "esm", "--no-codeSplitting", "-o", out, "--external", "jsdom",
  ])) || (await step("loading the tests", [out, "../test-data"]));
process.exitCode = code;
