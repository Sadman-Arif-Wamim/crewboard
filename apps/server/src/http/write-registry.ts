// The five ways a write endpoint may be registered. The write guard (idempotency.ts) refuses any
// POST, PUT, PATCH or DELETE handler that none of them created. Only object identity is kept,
// and the sets grow with the routes registered, so they are a registry, not shared mutable state.

const idempotentHandlers = new WeakSet<object>();
const preAuthHandlers = new WeakSet<object>();
const personHandlers = new WeakSet<object>();
const runnerPairingHandlers = new WeakSet<object>();
const agentToolHandlers = new WeakSet<object>();
const fencedHandlers = new WeakSet<object>();

/** Records a handler created by `writeRoute`, which makes it idempotent. */
export function registerIdempotentHandler(handler: object): void {
  idempotentHandlers.add(handler);
}

/** Records a handler created by `preAuthRoute`, for one of its allowlisted endpoints. */
export function registerPreAuthHandler(handler: object): void {
  preAuthHandlers.add(handler);
}

/** Records a handler created by `personRoute`, for one of its allowlisted endpoints. */
export function registerPersonHandler(handler: object): void {
  personHandlers.add(handler);
}

/** Records a handler created by `runnerPairingRoute`, for one of its allowlisted endpoints. */
export function registerRunnerPairingHandler(handler: object): void {
  runnerPairingHandlers.add(handler);
}

/**
 * Records the MCP endpoint's handler. MCP sends no Idempotency-Key, so its tools that write make
 * each call idempotent themselves (mcp/write-tools.ts, ADR 0031).
 */
export function registerAgentToolHandler(handler: object): void {
  agentToolHandlers.add(handler);
}

/** Whether a write handler was created one of these ways. */
export function isRegisteredWriteHandler(handler: object): boolean {
  return (
    idempotentHandlers.has(handler) ||
    preAuthHandlers.has(handler) ||
    personHandlers.has(handler) ||
    runnerPairingHandlers.has(handler) ||
    agentToolHandlers.has(handler)
  );
}

/** Records a handler created by `fencedRunnerRoute`, which checks the runner's fencing token. */
export function registerFencedHandler(handler: object): void {
  fencedHandlers.add(handler);
}

/** Whether a handler was created by `fencedRunnerRoute`. */
export function isFencedHandler(handler: object): boolean {
  return fencedHandlers.has(handler);
}
