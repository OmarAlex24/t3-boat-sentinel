/** Narrow upgrade-only interface passed to HTTP handlers; never a prototype-cloned Bun.Server. */
export interface WebSocketUpgradeServer<T> {
  upgrade(req: Request, options: { headers?: HeadersInit; data: T }): boolean;
}
