/** The events of a checked-out connection; pg's `Client` fits. */
export interface ConnectionEvents {
  on(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
}

export interface ConnectionErrorWatch {
  /** The first error the connection emitted while watched, if any. */
  readonly error: () => Error | undefined;
  /** Removes the listener. Call it right before releasing the connection. */
  readonly stop: () => void;
}

/**
 * Listens for `error` on a connection while it is checked out. pg emits it when the connection
 * fails, such as when Postgres restarts or ends the session, and the pool listens only while the
 * connection is idle; with no listener, Node would turn it into an uncaught exception that ends
 * the process. A query in flight still rejects on its own. The error is kept so the caller can
 * release the connection with it, which makes the pool discard it instead of reusing it.
 */
export function watchConnectionErrors(connection: ConnectionEvents): ConnectionErrorWatch {
  let first: Error | undefined;
  const listener = (error: Error): void => {
    first ??= error;
  };
  connection.on('error', listener);
  return {
    error: () => first,
    stop: () => {
      connection.off('error', listener);
    },
  };
}
