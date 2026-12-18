/**
 * AbortSignal-aware Gaussian polls — thin async/await helper (no RxJS).
 */
import { Gauss, sampleGauss } from "./constants.js";

const cancelledError = () =>
  Object.assign(new Error("command cancelled"), { cancelled: true });

const throwIfAborted = (signal) => {
  if (signal?.aborted) throw cancelledError();
};

/**
 * Sleep `ms`, rejecting early if `signal` aborts.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
export const abortableSleep = (ms, signal) => {
  const wait = Math.max(0, Number(ms) || 0);
  if (signal?.aborted) return Promise.reject(cancelledError());
  if (wait <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(tid);
      reject(cancelledError());
    };
    const tid = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, wait);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
};

/**
 * Poll `sample()` until truthy or `deadlineMs` elapses.
 * Sleeps with Gaussian delays between attempts. Throws on abort.
 *
 * @param {{
 *   signal?: AbortSignal,
 *   sample: () => any | Promise<any>,
 *   mean?: number,
 *   sigma?: number,
 *   lo?: number,
 *   hi?: number,
 *   deadlineMs: number,
 *   onTick?: () => void | Promise<void>,
 * }} opts
 * @returns {Promise<any>} last truthy sample, or null/undefined if deadline hit
 */
export const pollUntil = async ({
  signal,
  sample,
  mean = Gauss.poll.mean,
  sigma = Gauss.poll.sigma,
  lo = Gauss.poll.lo,
  hi = Gauss.poll.hi,
  deadlineMs,
  onTick,
} = {}) => {
  if (typeof sample !== "function") {
    throw new Error("pollUntil: sample required");
  }
  const deadline = Date.now() + Math.max(0, Number(deadlineMs) || 0);
  let last;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    if (typeof onTick === "function") await onTick();
    throwIfAborted(signal);
    last = await sample();
    if (last) return last;
    const left = deadline - Date.now();
    if (left <= 0) break;
    const nap = Math.min(left, sampleGauss({ mean, sigma, lo, hi }));
    await abortableSleep(nap, signal);
  }
  throwIfAborted(signal);
  last = await sample();
  return last || null;
};
