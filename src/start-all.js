/**
 * Production-safe combined process supervisor for single-container deployments
 * (e.g. Render Free Docker Web Service).
 *
 * Runs BOTH the API server (`src/server.js`) and the BullMQ dispatch worker
 * (`src/workers/dispatch.worker.js`) as separate child OS processes:
 * - Prevents duplicate worker instances (exactly 1 API + 1 worker).
 * - Forwards SIGTERM/SIGINT gracefully to both children with a bounded SIGKILL fallback.
 * - If either process exits unexpectedly, shuts down the other and exits non-zero
 *   so the container runtime restarts cleanly.
 *
 * Existing separate commands (`npm start`, `npm run worker`) remain completely unchanged.
 * @module start-all
 */

import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const DEFAULT_API_SCRIPT = path.join(PROJECT_ROOT, "src/server.js");
const DEFAULT_WORKER_SCRIPT = path.join(PROJECT_ROOT, "src/workers/dispatch.worker.js");
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8000;

/**
 * Terminates a child process gracefully with SIGTERM, escalating to SIGKILL after `timeoutMs`.
 * @param {import("child_process").ChildProcess | null} child
 * @param {string} signal
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function terminateChild(child, signal, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };

    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      finish();
    }, timeoutMs);

    child.once("exit", finish);

    try {
      child.kill(signal);
    } catch {
      finish();
    }
  });
}

/**
 * Creates and starts a combined supervisor for one API process and one worker process.
 * @param {object} [options]
 * @param {string[]} [options.apiArgs]
 * @param {string[]} [options.workerArgs]
 * @param {number} [options.shutdownTimeoutMs]
 * @param {typeof spawn} [options.spawnFn]
 * @param {(code: number) => void} [options.onExit]
 * @param {object} [options.logger]
 */
export function startCombinedSupervisor({
  apiArgs = [DEFAULT_API_SCRIPT],
  workerArgs = [DEFAULT_WORKER_SCRIPT],
  shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  spawnFn = spawn,
  onExit = (code) => process.exit(code),
  logger = console,
} = {}) {
  let shuttingDown = false;
  let started = false;
  let apiChild = null;
  let workerChild = null;
  let exitPromise = null;

  const cleanupSignalListeners = () => {
    process.removeListener("SIGTERM", handleSigterm);
    process.removeListener("SIGINT", handleSigint);
  };

  const shutdown = (reason, signal = "SIGTERM", exitCode = 0) => {
    if (shuttingDown) return exitPromise;
    shuttingDown = true;
    logger.log(`[start-all] Shutting down (${reason}) with ${signal}...`);
    cleanupSignalListeners();

    exitPromise = Promise.all([
      terminateChild(apiChild, signal, shutdownTimeoutMs),
      terminateChild(workerChild, signal, shutdownTimeoutMs),
    ]).then(() => {
      logger.log(`[start-all] All child processes stopped. Exiting with code ${exitCode}.`);
      onExit(exitCode);
    });

    return exitPromise;
  };

  const handleSigterm = () => shutdown("received SIGTERM", "SIGTERM", 0);
  const handleSigint = () => shutdown("received SIGINT", "SIGINT", 0);

  const attachExitHandler = (name, child) => {
    child.once("exit", (code, signal) => {
      if (shuttingDown) return;
      const details = signal ? `signal ${signal}` : `exit code ${code}`;
      const failureCode = typeof code === "number" && code !== 0 ? code : 1;
      logger.error(`[start-all] ${name} exited unexpectedly (${details}). Stopping sibling process.`);
      shutdown(`${name} exited unexpectedly`, "SIGTERM", failureCode);
    });

    child.once("error", (err) => {
      if (shuttingDown) return;
      logger.error(`[start-all] Failed to spawn ${name}: ${err.message}`);
      shutdown(`${name} spawn failure`, "SIGTERM", 1);
    });
  };

  if (started) {
    throw new Error("Combined supervisor has already been started");
  }
  started = true;

  apiChild = spawnFn(process.execPath, apiArgs, {
    cwd: PROJECT_ROOT,
    env: process.env,
    stdio: "inherit",
  });
  workerChild = spawnFn(process.execPath, workerArgs, {
    cwd: PROJECT_ROOT,
    env: process.env,
    stdio: "inherit",
  });

  attachExitHandler("api", apiChild);
  attachExitHandler("worker", workerChild);

  process.on("SIGTERM", handleSigterm);
  process.on("SIGINT", handleSigint);

  logger.log(`[start-all] Started api (pid=${apiChild.pid}) and worker (pid=${workerChild.pid})`);

  return {
    get apiChild() {
      return apiChild;
    },
    get workerChild() {
      return workerChild;
    },
    shutdown,
  };
}

// Run only when executed directly (`node src/start-all.js` / `npm run start:all`).
if (process.argv[1] && process.argv[1].endsWith("start-all.js")) {
  startCombinedSupervisor();
}
