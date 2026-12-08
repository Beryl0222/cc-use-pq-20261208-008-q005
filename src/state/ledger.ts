import { createHash } from 'node:crypto';
import { demand, parseEnvelope, parseEvent, type Begin, type Located, type Sample } from '../protocol/events.js';
import type { Bytes, RawFrame } from '../wire/frames.js';

export type SampleEvidence = { sample: Sample; frame: Bytes; payload: Bytes; checksum: string; raw: string };

interface OpenBatch {
  opener: Begin;
  from: number;
  samples: SampleEvidence[];
  strips: Set<string>;
  frames: RawFrame[];
}

export interface RetainedFrame {
  kind: string | null;
  batch: string | null;
  frame: Bytes;
  payload: Bytes;
  checksum: string;
  raw: string;
}

export interface Quarantine {
  batch: string;
  version: number | null;
  requires: string[];
  unsupported: string[];
  reason: 'unsupported-capability';
  closed: 'commit' | 'cancel' | null;
  byteRange: Bytes;
  frames: RetainedFrame[];
}

export interface ConflictRecord {
  batch: string;
  version: 2;
  requires: string[];
  reason: 'interpreted-conflict';
  byteRange: Bytes;
  frames: RetainedFrame[];
  contentDigest: string;
  evidenceDigest: string;
}

export interface SupplementRef {
  byteRange: Bytes;
  evidenceDigest: string;
  frames: RetainedFrame[];
}

export interface Edition {
  begin: Begin;
  samples: SampleEvidence[];
  byteRange: Bytes;
  digest: string;
  evidenceDigest?: string;
  supplements?: SupplementRef[];
}

export interface Receipt {
  batch: string;
  district: string;
  observed: string;
  outcome: 'published' | 'replay' | 'cancelled' | 'supplemented' | 'conflicted' | 'quarantined';
  received: number;
  byteRange: Bytes;
  digest: string | null;
  version?: 2;
  requires?: string[];
  contentDigest?: string;
  evidenceDigest?: string;
  closed?: 'commit' | 'cancel';
  unsupported?: string[];
}

export const maxBatches = 6000;
export const retainedFrameLimit = 80_000;

/** 新版站点当前具备的影响判读能力；清单之外的必要能力触发整批隔离。 */
export const supportedCapabilities: readonly string[] = [];

function order(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

function retain(frame: RawFrame, row: Record<string, unknown> | null): RetainedFrame {
  const kind = row && typeof row.kind === 'string' ? row.kind : null;
  const batch = row && typeof row.batch === 'string' && /^[a-z][a-z0-9_-]{0,47}$/i.test(row.batch)
    ? (row.batch as string) : null;
  return { kind, batch, frame: frame.frame, payload: frame.payload, checksum: frame.checksum, raw: frame.text };
}

/** 只覆盖影响判读的核心字段：批次身份、条带、范围、状态与说明。 */
function interpretedShape(open: OpenBatch) {
  return {
    begin: {
      kind: open.opener.kind, batch: open.opener.batch, district: open.opener.district,
      observed: open.opener.observed, count: open.opener.count,
    },
    samples: open.samples.map(item => interpretedSample(item.sample)),
  };
}

function interpretedSample(s: Sample) {
  return {
    kind: s.kind, batch: s.batch, seq: s.seq, strip: s.strip, sector: s.sector,
    from: s.from, to: s.to, state: s.state, note: s.note,
  };
}

/** 完整证据形状：在判读形状之外纳入样本附带数据；版本与能力声明单独留痕，不参与证据比较。 */
function fullShape(open: OpenBatch) {
  return {
    begin: interpretedShape(open).begin,
    samples: open.samples.map(item => item.sample.extras ? item.sample : interpretedSample(item.sample)),
  };
}

function hashShape(shape: unknown): string {
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

/** 判读内容摘要：等价重发与纯证据新增在此摘要下无法区分。 */
function contentIdentify(open: OpenBatch): string {
  return hashShape(interpretedShape(open));
}

/** 完整证据摘要：附带数据或声明不同则摘要不同。 */
function evidenceIdentify(open: OpenBatch): string {
  return hashShape(fullShape(open));
}

interface QuarantineSession {
  batch: string;
  version: number | null;
  requires: string[];
  unsupported: string[];
  from: number;
  frames: RetainedFrame[];
}

export class Ledger {
  private active: OpenBatch | null = null;
  private quarantine: QuarantineSession | null = null;
  private registered = new Map<string, Edition>();
  private latestByDistrict = new Map<string, Edition>();
  private quarantineLog: Quarantine[] = [];
  private conflictLog: ConflictRecord[] = [];
  private terminalOffset = 0;
  private terminalCount = 0;
  private retainedFrames = 0;
  private chain = '0'.repeat(64);
  readonly receipts: Receipt[] = [];

  get offset(): number { return this.terminalOffset; }
  get sequence(): number { return this.terminalCount; }
  get fingerprint(): string { return this.chain; }
  get retainedCount(): number { return this.retainedFrames; }

  get editions(): Edition[] {
    return [...this.registered.values()];
  }

  get quarantined(): Quarantine[] {
    return this.quarantineLog;
  }

  get conflicts(): ConflictRecord[] {
    return this.conflictLog;
  }

  current(district?: string): Edition[] {
    if (district !== undefined) {
      const edition = this.latestByDistrict.get(district);
      return edition ? [edition] : [];
    }
    return [...this.latestByDistrict.values()].sort((a, b) => order(a.begin.district,b.begin.district));
  }

  private reserve(frames: number, at: number): void {
    demand(this.retainedFrames + frames <= retainedFrameLimit, 'capacity', at, '已达到本次观测留存上限');
  }

  private record(receipt: Receipt): void {
    this.terminalCount++;
    this.terminalOffset = receipt.byteRange.to;
    this.chain = createHash('sha256').update(this.chain).update(JSON.stringify(receipt)).digest('hex');
    this.receipts.push(receipt);
  }

  private begin(frame: RawFrame, located: Located, event: Begin): void {
    const at = located.frame.from;
    demand(!this.active, 'nested-begin', at, '上一个观测批次仍在接收中');
    demand(this.terminalCount < maxBatches, 'capacity', at, '已达到本次复核上限');
    if (event.version === 2) {
      const requires = event.requires ?? [];
      const unsupported = requires.filter(name => !supportedCapabilities.includes(name));
      if (unsupported.length) {
        this.quarantine = {
          batch: event.batch, version: 2, requires, unsupported, from: at,
          frames: [retain(frame, parseEnvelope(frame))],
        };
        return;
      }
    }
    this.active = { opener: event, from: at, samples: [], strips: new Set(), frames: [frame] };
  }

  private append(frame: RawFrame, open: OpenBatch, located: Located, event: Sample): void {
    const at = located.frame.from;
    const seq = open.samples.length + 1;
    demand(event.seq === seq, 'sequence', at, '观测编号不连续');
    demand(seq <= open.opener.count, 'count', at, '超过登记的观测记录数');
    demand(!open.strips.has(event.strip), 'duplicate-strip', at, '一个批次不能重复登记条带');
    open.strips.add(event.strip);
    open.frames.push(frame);
    open.samples.push({ sample: event, frame: located.frame, payload: located.payload,
      checksum: located.checksum, raw: located.raw });
  }

  private commit(open: OpenBatch, bytes: Bytes): void {
    demand(open.samples.length === open.opener.count, 'count', bytes.to, '已收观测数量与登记不符');
    const legacyDigest = contentIdentify(open);
    const fullDigest = evidenceIdentify(open);
    const { batch, district, observed } = open.opener;
    const previous = this.registered.get(batch);
    if (previous) {
      if (open.opener.version !== 2) {
        demand(previous.digest === legacyDigest, 'identity-conflict', bytes.to, '批次编号已经绑定不同观测');
        this.record({ batch, district, observed, byteRange: bytes, outcome: 'replay',
          received: open.samples.length, digest: legacyDigest });
        return;
      }
      if (previous.digest !== legacyDigest) {
        // 新版重发改写了真实判读范围：不是等价，也不能覆盖已接受版本，整批留证隔离。
        const allFrames = open.frames.map(item => retain(item, parseEnvelope(item)));
        this.reserve(allFrames.length, bytes.to);
        this.retainedFrames += allFrames.length;
        const record: ConflictRecord = {
          batch, version: 2, requires: open.opener.requires ?? [], reason: 'interpreted-conflict',
          byteRange: bytes, frames: allFrames, contentDigest: legacyDigest, evidenceDigest: fullDigest,
        };
        this.conflictLog.push(record);
        this.record({ batch, district, observed, byteRange: bytes, outcome: 'conflicted',
          received: open.samples.length, digest: null, version: 2, requires: open.opener.requires ?? [],
          contentDigest: legacyDigest, evidenceDigest: fullDigest });
        return;
      }
      if ((previous.evidenceDigest ?? previous.digest) !== fullDigest) {
        // 判读内容等价，只新增可保留但不影响判读的附带证据。
        const allFrames = open.frames.map(item => retain(item, parseEnvelope(item)));
        this.reserve(allFrames.length, bytes.to);
        this.retainedFrames += allFrames.length;
        const supplement: SupplementRef = { byteRange: bytes, evidenceDigest: fullDigest, frames: allFrames };
        (previous.supplements ??= []).push(supplement);
        this.record({ batch, district, observed, byteRange: bytes, outcome: 'supplemented',
          received: open.samples.length, digest: legacyDigest, version: 2,
          requires: open.opener.requires ?? [], contentDigest: legacyDigest, evidenceDigest: fullDigest });
        return;
      }
      this.record({ batch, district, observed, byteRange: bytes, outcome: 'replay',
        received: open.samples.length, digest: legacyDigest, version: 2,
        requires: open.opener.requires ?? [], contentDigest: legacyDigest, evidenceDigest: fullDigest });
      return;
    }
    const current = this.latestByDistrict.get(district);
    demand(!current || current.begin.observed < observed, 'observation-order', bytes.to, '同一区域需要更新的观测时刻');
    this.reserve(open.samples.length, bytes.to);
    this.retainedFrames += open.samples.length;
    const v2 = open.opener.version === 2;
    const edition: Edition = {
      begin: open.opener, samples: open.samples, byteRange: bytes, digest: legacyDigest,
      ...(v2 ? { evidenceDigest: fullDigest, supplements: [] as SupplementRef[] } : {}),
    };
    this.registered.set(batch, edition);
    this.latestByDistrict.set(district, edition);
    this.record({ batch, district, observed, byteRange: bytes, outcome: 'published',
      received: open.samples.length, digest: legacyDigest,
      ...(v2 ? { version: 2 as const, requires: open.opener.requires ?? [],
        contentDigest: legacyDigest, evidenceDigest: fullDigest } : {}) });
  }

  /** 隔离批次只做帧级留证：不解释样本内容，兼容批次在其后继续接收。 */
  private ingestQuarantine(frame: RawFrame): void {
    const session = this.quarantine!;
    let row: Record<string, unknown> | null = null;
    try {
      row = parseEnvelope(frame);
    } catch (error) {
      this.quarantine = null;
      throw error;
    }
    session.frames.push(retain(frame, row));
    const kind = row.kind;
    if (kind !== 'commit' && kind !== 'cancel') return;
    demand(typeof row.batch === 'string' && row.batch === session.batch,
      'batch', frame.frame.from, '隔离批次收尾与开启记录不符');
    const bytes: Bytes = { from: session.from, to: frame.frame.to };
    this.reserve(session.frames.length, frame.frame.to);
    this.retainedFrames += session.frames.length;
    const closed = kind as 'commit' | 'cancel';
    const record: Quarantine = {
      batch: session.batch, version: session.version, requires: session.requires,
      unsupported: session.unsupported, reason: 'unsupported-capability', closed,
      byteRange: bytes, frames: session.frames,
    };
    this.quarantineLog.push(record);
    this.record({
      batch: session.batch, district: '', observed: '', byteRange: bytes, outcome: 'quarantined',
      received: session.frames.length, digest: null, version: 2, requires: session.requires,
      closed, unsupported: session.unsupported,
    });
    this.quarantine = null;
  }

  ingest(frame: RawFrame): void {
    if (this.quarantine) {
      this.ingestQuarantine(frame);
      return;
    }
    const v2 = this.active?.opener.version === 2;
    const located = parseEvent(frame, v2);
    const { event } = located;
    if (event.kind === 'begin') { this.begin(frame, located, event); return; }
    const open = this.active;
    demand(open && event.batch === open.opener.batch, 'batch', frame.frame.from, '事件与当前观测批次不符');
    if (event.kind === 'sample') { this.append(frame, open, located, event); return; }
    demand(event.count === open.samples.length, 'count', frame.frame.from, '收尾记录数与暂存记录不一致');
    open.frames.push(frame);
    const byteRange = { from: open.from, to: frame.frame.to };
    if (event.kind === 'commit') {
      this.commit(open, byteRange);
    } else {
      this.record({ batch: open.opener.batch, district: open.opener.district, observed: open.opener.observed,
        byteRange, received: open.samples.length, outcome: 'cancelled', digest: null });
    }
    this.active = null;
  }

  finish(at: number): void {
    demand(!this.quarantine, 'open-batch', at, '隔离批次缺少收尾记录');
    demand(!this.active, 'open-batch', at, '观测流结束时仍有未提交批次');
  }
}
