import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { demand } from '../protocol/events.js';
import type { ConflictRecord, Ledger, Quarantine, RetainedFrame } from '../state/ledger.js';
import { crc } from '../wire/checksum.js';

export interface QuarantineEntry {
  batch: string;
  reason: Quarantine['reason'] | ConflictRecord['reason'];
  version: number | null;
  requires: string[];
  unsupported: string[];
  closed: Quarantine['closed'];
  byteRange: Quarantine['byteRange'];
  frames: RetainedFrame[];
  contentDigest?: string;
  evidenceDigest?: string;
}

export function listQuarantine(ledger: Ledger): {
  quarantined: QuarantineEntry[];
  conflicts: QuarantineEntry[];
  through: number;
  chain: string;
} {
  const quarantined: QuarantineEntry[] = ledger.quarantined.map(item => ({
    batch: item.batch, reason: item.reason, version: item.version, requires: item.requires,
    unsupported: item.unsupported, closed: item.closed, byteRange: item.byteRange, frames: item.frames,
  }));
  const conflicts: QuarantineEntry[] = ledger.conflicts.map(item => ({
    batch: item.batch, reason: item.reason, version: item.version, requires: item.requires,
    unsupported: [], closed: 'commit', byteRange: item.byteRange, frames: item.frames,
    contentDigest: item.contentDigest, evidenceDigest: item.evidenceDigest,
  }));
  return { quarantined, conflicts, through: ledger.offset, chain: ledger.fingerprint };
}

function find(ledger: Ledger, batch: string, index: number): RetainedFrame[] {
  const hit = ledger.quarantined.find(item => item.batch === batch)
    ?? ledger.conflicts.find(item => item.batch === batch);
  demand(hit, 'batch', 0, '找不到隔离或冲突批次');
  const frames = hit.frames;
  demand(index >= 0 && index < frames.length, 'frame', 0, '帧序号超出留证范围');
  return frames;
}

/** 按隔离时记录的帧坐标回读原始字节，重新核对 CRC 与 SHA-256，坐标不随后续追加改变。 */
export async function quarantineEvidence(path: string, ledger: Ledger, batch: string, index: number) {
  const frames = find(ledger, batch, index);
  const target = frames[index];
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    demand((await handle.stat()).isFile(), 'file', 0, '需要普通观测文件');
    const length = target.payload.to - target.payload.from;
    demand(length > 0 && length <= 65_536, 'length', target.payload.from, '载荷范围无效');
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(bytes, offset, length - offset, target.payload.from + offset);
      demand(bytesRead > 0, 'short-read', target.payload.from + offset, '载荷已不完整');
      offset += bytesRead;
    }
    demand(crc(bytes) === target.checksum, 'checksum', target.payload.from, '原始载荷与留证时不符');
    return {
      batch, index, frame: target.frame, payload: target.payload, checksum: target.checksum,
      raw: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      sha: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    await handle.close();
  }
}
