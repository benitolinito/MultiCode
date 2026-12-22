/**
 * Helpers for Node processes only (the relay, the host, clients and tests): they use Buffer, so the Worker relay and
 * the browser never load this module. Exported only as `@multicode/protocol/node`.
 */

/** What a `ws` socket's 'message' event carries (ws's `RawData`), spelled out so this package need not depend on ws. */
export type RawData = Buffer | ArrayBuffer | Buffer[];

/** A message's bytes as one Buffer, copied only when it arrived in fragments. */
export function rawBytes(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
