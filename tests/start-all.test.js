/**
 * Tests for the combined API + Worker supervisor (`src/start-all.js`).
 * Uses lightweight fake child Node scripts to verify graceful shutdown,
 * fail-together behavior when either process exits, and idempotent shutdown.
 */

import { describe, expect, it } from "vitest";
import { startCombinedSupervisor } from "../src/start-all.js";

const STAY_ALIVE_CODE = "setInterval(() => {}, 1000);";
const EXIT_SOON_CODE = "setTimeout(() => process.exit(2), 150);";

function waitForExit() {
  let resolveExit;
  const promise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  return { promise, onExit: resolveExit };
}

describe("Combined Startup Supervisor (src/start-all.js)", () => {
  it("starts exactly one API and one worker child and shuts down both gracefully", async () => {
    const { promise: exited, onExit } = waitForExit();
    const quietLogger = { log: () => {}, error: () => {} };

    const supervisor = startCombinedSupervisor({
      apiArgs: ["-e", STAY_ALIVE_CODE],
      workerArgs: ["-e", STAY_ALIVE_CODE],
      shutdownTimeoutMs: 3000,
      onExit,
      logger: quietLogger,
    });

    expect(supervisor.apiChild.pid).toBeGreaterThan(0);
    expect(supervisor.workerChild.pid).toBeGreaterThan(0);
    expect(supervisor.apiChild.pid).not.toBe(supervisor.workerChild.pid);

    // Calling shutdown twice must be idempotent
    supervisor.shutdown("test shutdown", "SIGTERM", 0);
    supervisor.shutdown("duplicate shutdown", "SIGTERM", 0);

    const exitCode = await exited;
    expect(exitCode).toBe(0);
    expect(supervisor.apiChild.exitCode !== null || supervisor.apiChild.signalCode !== null).toBe(true);
    expect(supervisor.workerChild.exitCode !== null || supervisor.workerChild.signalCode !== null).toBe(true);
  }, 10_000);

  it("stops the API process and exits non-zero if the worker exits unexpectedly", async () => {
    const { promise: exited, onExit } = waitForExit();
    const quietLogger = { log: () => {}, error: () => {} };

    const supervisor = startCombinedSupervisor({
      apiArgs: ["-e", STAY_ALIVE_CODE],
      workerArgs: ["-e", EXIT_SOON_CODE],
      shutdownTimeoutMs: 3000,
      onExit,
      logger: quietLogger,
    });

    const exitCode = await exited;
    expect(exitCode).toBe(2);
    expect(supervisor.apiChild.exitCode !== null || supervisor.apiChild.signalCode !== null).toBe(true);
  }, 10_000);

  it("stops the worker process and exits non-zero if the API exits unexpectedly", async () => {
    const { promise: exited, onExit } = waitForExit();
    const quietLogger = { log: () => {}, error: () => {} };

    const supervisor = startCombinedSupervisor({
      apiArgs: ["-e", EXIT_SOON_CODE],
      workerArgs: ["-e", STAY_ALIVE_CODE],
      shutdownTimeoutMs: 3000,
      onExit,
      logger: quietLogger,
    });

    const exitCode = await exited;
    expect(exitCode).toBe(2);
    expect(supervisor.workerChild.exitCode !== null || supervisor.workerChild.signalCode !== null).toBe(true);
  }, 10_000);
});
