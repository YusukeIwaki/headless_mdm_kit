// PlistCodec (ARCHITECTURE §12 plist/). XML plist via `plist` (named imports —
// default import fails on Bun), binary plist via bplist-creator/bplist-parser.
// Dependencies introduced for this module: plist, bplist-creator, bplist-parser.
import { build as xmlBuild, parse as xmlParse } from "plist";
import bplistCreate from "bplist-creator";
import * as bplistParser from "bplist-parser";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isBinaryPlist(bytes: Uint8Array): boolean {
  return bytes.length >= 6 && decoder.decode(bytes.subarray(0, 6)) === "bplist";
}

/** Parse XML or binary plist bytes. <data> -> Buffer, <date> -> Date. */
export function parsePlist(bytes: Uint8Array | string): unknown {
  const u8 = typeof bytes === "string" ? encoder.encode(bytes) : bytes;
  if (isBinaryPlist(u8)) {
    const out = (bplistParser as { parseBuffer(b: Buffer): unknown[] }).parseBuffer(Buffer.from(u8));
    return Array.isArray(out) ? out[0] : out;
  }
  return xmlParse(decoder.decode(u8)) as unknown;
}

/** Build XML plist bytes (the form MDM CheckIn/Connect use on the wire). */
export function buildPlist(value: unknown): Uint8Array {
  return encoder.encode(xmlBuild(value as never));
}

export function buildBinaryPlist(value: unknown): Uint8Array {
  return new Uint8Array((bplistCreate as (v: unknown) => Buffer)(value));
}

/** Deep-convert Buffers to base64 strings so a plist value survives JSON storage. */
export function plistToJsonSafe(value: unknown): unknown {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { $data: Buffer.from(value as Uint8Array).toString("base64") };
  }
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Array.isArray(value)) return value.map(plistToJsonSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plistToJsonSafe(v)]));
  }
  return value;
}

export function jsonSafeToPlist(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonSafeToPlist);
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.$data === "string" && Object.keys(o).length === 1) return Buffer.from(o.$data, "base64");
    if (typeof o.$date === "string" && Object.keys(o).length === 1) return new Date(o.$date);
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, jsonSafeToPlist(v)]));
  }
  return value;
}
