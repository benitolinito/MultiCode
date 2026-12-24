import { describe, expect, it } from "vitest";
import { newRejoinIdentity } from "./session.js";
import {
  TransferAssembly,
  TransferIntegrityError,
  decodeTransferPackage,
  encodeTransferPackage,
  newTransferExchange,
  newTransferId,
  openTransfer,
  rejoinPublicKey,
  sealTransfer,
  transferChunkBytes,
  transferChunks,
  transferIdPattern,
  transferKey,
  transferKeyPattern,
  transferProof,
  transferProofPattern,
  verifyTransferProof,
  type TransferBinding,
} from "./transfer.js";

function pair() {
  const host = newTransferExchange();
  const target = newTransferExchange();
  const binding: TransferBinding = { transferId: newTransferId(), code: "ABCDE-FGHJK", hostDh: host.publicKey, targetDh: target.publicKey };
  return { host, target, binding };
}

describe("room handoff crypto", () => {
  it("makes IDs, keys and proofs the wire schema accepts", () => {
    const { binding } = pair();
    const identity = newRejoinIdentity();
    expect(binding.transferId).toMatch(transferIdPattern);
    expect(binding.hostDh).toMatch(transferKeyPattern);
    expect(rejoinPublicKey(identity)).toMatch(transferKeyPattern);
    expect(transferProof(identity, binding)).toMatch(transferProofPattern);
  });

  it("accepts the admitted rejoin key's proof and refuses any other", () => {
    const { binding } = pair();
    const target = newRejoinIdentity();
    const intruder = newRejoinIdentity();
    const proof = transferProof(target, binding);
    expect(verifyTransferProof(rejoinPublicKey(target), proof, binding)).toBe(true);
    // Someone else's key, signing their own X25519 key in the target's place.
    expect(verifyTransferProof(rejoinPublicKey(target), transferProof(intruder, binding), binding)).toBe(false);
    // The target's proof replayed for another key, transfer or room.
    expect(verifyTransferProof(rejoinPublicKey(target), proof, { ...binding, targetDh: newTransferExchange().publicKey })).toBe(false);
    expect(verifyTransferProof(rejoinPublicKey(target), proof, { ...binding, transferId: newTransferId() })).toBe(false);
    expect(verifyTransferProof(rejoinPublicKey(target), proof, { ...binding, code: "WXYZ2-3456K" })).toBe(false);
    expect(verifyTransferProof("not-a-key", proof, binding)).toBe(false);
    expect(verifyTransferProof(rejoinPublicKey(target), "x".repeat(86), binding)).toBe(false);
  });

  it("derives the same phase key on both sides and a different one per phase", () => {
    const { host, target, binding } = pair();
    const hostKey = transferKey(host.privateKey, binding.targetDh, binding, "package");
    expect(transferKey(target.privateKey, binding.hostDh, binding, "package").equals(hostKey)).toBe(true);
    expect(transferKey(host.privateKey, binding.targetDh, binding, "commit").equals(hostKey)).toBe(false);
    // A room code in another spelling is the same room.
    expect(transferKey(target.privateKey, binding.hostDh, { ...binding, code: "abcdefghjk" }, "package").equals(hostKey)).toBe(true);
  });

  it("opens what it sealed and refuses a tampered chunk, another phase, another transfer or another key", () => {
    const { host, target, binding } = pair();
    const key = transferKey(host.privateKey, binding.targetDh, binding, "package");
    const plaintext = Buffer.alloc(transferChunkBytes * 2 + 17, 7);
    const sealed = sealTransfer(key, binding.transferId, "package", plaintext);
    const chunks = transferChunks(sealed);
    expect(chunks).toHaveLength(3);

    const assemble = (parts: string[]) => {
      const assembly = new TransferAssembly();
      let whole: Buffer | undefined;
      parts.forEach((data, index) => { whole = assembly.add({ index, count: parts.length, data }); });
      return whole!;
    };
    const targetKey = transferKey(target.privateKey, binding.hostDh, binding, "package");
    expect(openTransfer(targetKey, binding.transferId, "package", assemble(chunks)).equals(plaintext)).toBe(true);

    const tampered = Buffer.from(chunks[1]!, "base64");
    tampered[100] = tampered[100]! ^ 1;
    expect(() => openTransfer(targetKey, binding.transferId, "package", assemble([chunks[0]!, tampered.toString("base64"), chunks[2]!]))).toThrow(TransferIntegrityError);
    expect(() => openTransfer(targetKey, binding.transferId, "commit", sealed)).toThrow(TransferIntegrityError);
    expect(() => openTransfer(targetKey, newTransferId(), "package", sealed)).toThrow(TransferIntegrityError);
    const stranger = newTransferExchange();
    expect(() => openTransfer(transferKey(stranger.privateKey, binding.hostDh, binding, "package"), binding.transferId, "package", sealed)).toThrow(TransferIntegrityError);
    expect(() => openTransfer(targetKey, binding.transferId, "package", sealed.subarray(0, 20))).toThrow(TransferIntegrityError);
  });

  it("takes chunks only in order and with one count", () => {
    const assembly = new TransferAssembly();
    expect(assembly.add({ index: 0, count: 3, data: "AAAA" })).toBeUndefined();
    expect(() => assembly.add({ index: 2, count: 3, data: "AAAA" })).toThrow(/out of order/);
    expect(() => assembly.add({ index: 1, count: 4, data: "AAAA" })).toThrow(/number of parts/);
    expect(() => new TransferAssembly().add({ index: 0, count: 0, data: "" })).toThrow(TransferIntegrityError);
    expect(() => new TransferAssembly().add({ index: 0, count: 1, data: Buffer.alloc(transferChunkBytes + 1).toString("base64") })).toThrow(/too large/);
    expect(assembly.received).toBe(1);
    expect(assembly.total).toBe(3);
  });

  it("frames a header and binary parts and refuses a truncated frame", () => {
    const encoded = encodeTransferPackage({ kind: "package", files: 2 }, [Buffer.from("bundle"), new Uint8Array()]);
    const decoded = decodeTransferPackage(encoded);
    expect(decoded.header).toEqual({ kind: "package", files: 2 });
    expect(decoded.parts.map((part) => part.toString())).toEqual(["bundle", ""]);
    expect(() => decodeTransferPackage(encoded.subarray(0, encoded.byteLength - 1))).toThrow(TransferIntegrityError);
    expect(() => decodeTransferPackage(new Uint8Array())).toThrow(/no header/);
    expect(() => decodeTransferPackage(encodeTransferPackage({}).subarray(0, 4))).toThrow(TransferIntegrityError);
    expect(() => decodeTransferPackage(encodeTransferPackage({}, Array.from({ length: 1_000 }, () => new Uint8Array())))).toThrow(/too many parts/);
  });
});
