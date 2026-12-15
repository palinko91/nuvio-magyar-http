'use strict';

/**
 * Deadline helpers (Phase 4). combineSignal merges an external abort signal
 * (request/provider deadline) with a per-operation timeout, preserving the
 * existing per-hop timeout values at call sites. `AbortSignal.any` needs
 * Node >= 20.3; package engines declare >=18, so feature-detect with a
 * manual controller-forwarding fallback instead of dropping the external
 * signal silently.
 */
function combineSignal(external, timeoutMs) {
  if (timeoutMs === 0) return AbortSignal.abort();
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!external && !hasTimeout) return undefined;
  if (external && external.aborted) return AbortSignal.abort();
  const timeoutSignal = hasTimeout ? AbortSignal.timeout(timeoutMs) : null;
  if (!external) return timeoutSignal;
  if (!timeoutSignal) return external;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([external, timeoutSignal]);
  }
  const ctrl = new AbortController();
  const onAbort = () => {
    if (!ctrl.signal.aborted) ctrl.abort(external.reason || timeoutSignal.reason);
  };
  external.addEventListener('abort', onAbort, { once: true });
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  return ctrl.signal;
}

function remainingMs(deadlineAt) {
  if (!Number.isFinite(deadlineAt)) return Infinity;
  return Math.max(0, deadlineAt - Date.now());
}

module.exports = { combineSignal, remainingMs };
