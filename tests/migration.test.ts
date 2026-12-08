import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { frameBytes } from '../src/wire/frames.js';
import { scan } from '../src/run/scan.js';
import { encodeEvents } from '../src/run/encode.js';
import { parseEvent } from '../src/protocol/events.js';
import { summarize } from '../src/view/coverage.js';
import { sourceRange } from '../src/view/audit.js';
import { listReceipts, outcomeFor } from '../src/view/receipts.js';
import { listQuarantine, quarantineEvidence } from '../src/view/quarantine.js';
import { scanFile } from '../src/replay/checkpoint.js';
import { certify, verifyCertificate } from '../src/replay/certificate.js';
import { atEvery, batch, begin, day, end, intake, material, sample, scratch, wire } from './fixtures.js';
import type { Begin, Event, Sample } from '../src/protocol/events.js';

function framed(row: Record<string, unknown>): Buffer {
  return frameBytes(Buffer.from(JSON.stringify(row), 'utf8'));
}

function v2Begin(id: string, count: number, requires: string[] = [], observed = day(8), district = 'north'): Record<string, unknown> {
  return { kind: 'begin', batch: id, district, observed, count, version: 2, requires };
}

function v2Sample(id: string, seq: number, extras?: Record<string, unknown>,
  changes: Partial<Sample> = {}): Record<string, unknown> {
  return { ...sample(id, seq, changes), ...(extras ? extras : {}) };
}

function v2Batch(id: string, requires: string[] = [], extras?: Record<string, unknown>,
  changes: Partial<Sample> = {}): Buffer {
  return Buffer.concat([
    framed(v2Begin(id, 1, requires)),
    framed(v2Sample(id, 1, extras, changes)),
    framed({ kind: 'commit', batch: id, count: 1 }),
  ]);
}

function legacyDigest(events: Event[]): string {
  const opener = events.find(row => row.kind === 'begin') as Begin;
  const samples = events.filter((row): row is Sample => row.kind === 'sample')
    .map(s => ({ kind: s.kind, batch: s.batch, seq: s.seq, strip: s.strip, sector: s.sector,
      from: s.from, to: s.to, state: s.state, note: s.note }));
  return createHash('sha256').update(JSON.stringify({ begin: opener, samples })).digest('hex');
}

function v2CopyOf(events: Event[], requires: string[] = [], extras?: Record<string, unknown>): Buffer {
  const opener = events.find((row): row is Begin => row.kind === 'begin');
  const samples = events.filter((row): row is Sample => row.kind === 'sample');
  const closer = events.find(row => row.kind === 'commit' || row.kind === 'cancel');
  assert.ok(opener && closer);
  const blocks = [framed({ kind: 'begin', batch: opener.batch, district: opener.district,
    observed: opener.observed, count: opener.count, version: 2, requires })];
  for (const item of samples) {
    const { kind, batch: id, seq, strip, sector, from, to, state, note } = item;
    blocks.push(framed({ kind, batch: id, seq, strip, sector, from, to, state, note, ...(extras ?? {}) }));
  }
  blocks.push(framed(JSON.parse(JSON.stringify(closer)) as Record<string, unknown>));
  return Buffer.concat(blocks);
}

test('迁移日整流：旧批次、等价重发、隔离批次与后续兼容批次各就其位', async () => {
  const oldBatch = wire(intake('legacy'));
  const equivalent = v2CopyOf(intake('legacy'));
  const quarantined = v2Batch('future', ['polar-imaging']);
  const later = wire(batch('after', day(9)));
  const data = Buffer.concat([oldBatch, equivalent, quarantined, later]);
  const { ledger, failure, consumed } = await scan(atEvery(data, 7));
  assert.equal(failure, null);
  assert.equal(consumed, data.length);
  assert.deepEqual(ledger.receipts.map(row => [row.batch, row.outcome]), [
    ['legacy', 'published'], ['legacy', 'replay'],
    ['future', 'quarantined'], ['after', 'published'],
  ]);
  assert.equal(ledger.editions.length, 2);
  assert.deepEqual(ledger.current().map(row => row.begin.batch), ['after']);
  assert.equal(ledger.quarantined.length, 1);
  const isolated = ledger.quarantined[0];
  assert.equal(isolated.batch, 'future');
  assert.deepEqual(isolated.unsupported, ['polar-imaging']);
  assert.equal(isolated.closed, 'commit');
  assert.equal(isolated.frames.length, 3);
  assert.deepEqual(isolated.frames.map(row => row.kind), ['begin', 'sample', 'commit']);
  assert.equal(ledger.conflicts.length, 0);
  // 首次接受的原文仍保持原位，隔离批次和后续批次都不改变坐标。
  assert.deepEqual(ledger.editions[0].byteRange, { from: 0, to: oldBatch.length });
  assert.ok(isolated.byteRange.from >= equivalent.length + oldBatch.length);
  const after = ledger.editions.find(row => row.begin.batch === 'after')!;
  assert.equal(after.byteRange.from, data.length - later.length);
  assert.ok(after.byteRange.to <= data.length);
  const frame = after.samples[0].frame;
  assert.ok(frame.from >= after.byteRange.from && frame.to <= after.byteRange.to);
});

test('附带字段留证但不进入判读，纯证据新增与真实冲突分开记账', async () => {
  const first = v2Batch('station2', [], { humidity: 42, source: 'sensor-a' });
  const supplemented = v2Batch('station2', [], { humidity: 43, source: 'sensor-a', trace: 'x' });
  const conflicted = v2Batch('station2', [], { humidity: 44 }, { to: 11 });
  const data = Buffer.concat([first, supplemented, conflicted]);
  const { ledger, failure } = await scan(atEvery(data, 5));
  assert.equal(failure, null);
  assert.deepEqual(ledger.receipts.map(row => row.outcome), ['published', 'supplemented', 'conflicted']);
  const edition = ledger.editions[0];
  assert.equal(edition.samples.length, 1);
  assert.deepEqual(edition.samples[0].sample.extras, { humidity: 42, source: 'sensor-a' });
  // 覆盖仍由核心范围决定，附带数据不产生任何状态。
  const cover = summarize(edition, { sector: 'east', from: 0, to: 12 });
  assert.deepEqual(cover.sectors[0].spans.map(row => [row.from, row.to, row.state]), [
    [0, 10, 'clear'], [10, 12, 'empty'],
  ]);
  assert.equal('version' in cover && cover.version, 2);
  if ('version' in cover) {
    assert.equal(cover.extras, 2);
    assert.equal(cover.supplementaryFrames, 3);
  }
  assert.equal(edition.supplements?.length, 1);
  assert.equal(edition.supplements?.[0].evidenceDigest, ledger.receipts[1].evidenceDigest);
  assert.deepEqual(edition.supplements?.[0].frames.map(row => row.kind), ['begin', 'sample', 'commit']);
  assert.equal(ledger.conflicts.length, 1);
  const conflict = ledger.conflicts[0];
  assert.equal(conflict.reason, 'interpreted-conflict');
  assert.notEqual(conflict.contentDigest, edition.digest);
  assert.equal(conflict.frames.length, 3);
  assert.deepEqual(conflict.frames.map(row => row.kind), ['begin', 'sample', 'commit']);
  // 冲突不得覆盖已接受版本：判读范围仍是旧的 [0,10)。
  assert.equal(edition.samples[0].sample.to, 10);
  const listed = listQuarantine(ledger);
  assert.equal(listed.conflicts[0].batch, 'station2');
  assert.deepEqual(listed.conflicts[0].unsupported, []);
});

test('改动真实范围的新版重发不能判成等价，内容摘要先于证据摘要分叉', async () => {
  const first = v2Batch('delta', [], { humidity: 1 });
  const widened = v2Batch('delta', [], { humidity: 1 }, { to: 12 });
  const { ledger } = await scan([Buffer.concat([first, widened])]);
  assert.equal(ledger.receipts[1].outcome, 'conflicted');
  assert.notEqual(ledger.receipts[1].contentDigest, ledger.receipts[0].contentDigest);
  assert.equal(ledger.editions.length, 1);
});

test('隔离批次不解释样本：无法识别的样本字段仍留证，后续兼容批次照常处理', async () => {
  const opener = framed(v2Begin('blind', 1, ['lidar']));
  const oddSample = framed({ kind: 'sample', batch: 'blind', seq: 1, strip: 'band1',
    sector: 'east', from: 0, to: 10, state: 'clear', note: 'n', scanMode: 'new-kind' });
  const closer = framed({ kind: 'commit', batch: 'blind', count: 1 });
  const next = wire(batch('clear-lane', day(9)));
  const { ledger } = await scan([Buffer.concat([opener, oddSample, closer, next])]);
  assert.equal(ledger.receipts[0].outcome, 'quarantined');
  const stored = ledger.quarantined[0].frames[1];
  assert.equal(stored.kind, 'sample');
  assert.equal(stored.batch, 'blind');
  assert.match(stored.raw, /scanMode/);
  assert.equal(ledger.receipts[1].outcome, 'published');
  assert.equal(ledger.receipts[1].batch, 'clear-lane');
});

test('取消收尾的隔离批次同样留证并标注 closed，收据链继续推进', async () => {
  const opener = framed(v2Begin('aborted', 1, ['radar']));
  const closer = framed({ kind: 'cancel', batch: 'aborted', count: 0 });
  const { ledger } = await scan([Buffer.concat([opener, closer])]);
  assert.equal(ledger.receipts[0].outcome, 'quarantined');
  assert.equal(ledger.quarantined[0].closed, 'cancel');
  assert.equal(ledger.sequence, 1);
});

test('隔离留证可按帧坐标回读原文，篡改后 CRC 复核失败', async () => {
  await scratch(async directory => {
    const data = Buffer.concat([
      v2Batch('sealed', ['sonar']),
      wire(batch('clean', day(9))),
    ]);
    const path = await material(directory, 'stream', data);
    const result = await scanFile(path, { chunk: 13, salvage: false });
    const proof = await quarantineEvidence(path, result.ledger, 'sealed', 1);
    assert.equal(proof.batch, 'sealed');
    assert.equal(proof.index, 1);
    assert.match(proof.raw, /"batch":"sealed"/);
    assert.equal(proof.sha.length, 64);
    const tampered = Buffer.from(data);
    tampered[proof.payload.from] ^= 1;
    const bad = await material(directory, 'tampered', tampered);
    await assert.rejects(quarantineEvidence(bad, result.ledger, 'sealed', 1), /原始载荷与留证时不符/);
    await assert.rejects(quarantineEvidence(path, result.ledger, 'sealed', 9), /帧序号/);
    await assert.rejects(quarantineEvidence(path, result.ledger, 'missing', 0), /找不到/);
  });
});

test('旧站点字节流按原方式复核：观察值、批次身份和帧坐标都不变化', async () => {
  const events = intake('legacy');
  const data = wire(events);
  const { ledger } = await scan(atEvery(data, 3));
  const edition = ledger.editions[0];
  assert.equal(edition.digest, legacyDigest(events));
  assert.equal(edition.evidenceDigest, undefined);
  assert.equal(edition.supplements, undefined);
  assert.deepEqual(edition.samples.map(row => row.sample), events.slice(1, -1));
  assert.deepEqual(edition.byteRange, { from: 0, to: data.length });
  const receipt = ledger.receipts[0];
  assert.deepEqual(Object.keys(receipt).sort(),
    ['batch','byteRange','digest','district','observed','outcome','received'].sort());
  const relocated = sourceRange(ledger, { from: 0, to: data.length });
  assert.deepEqual(relocated.quarantined, []);
  assert.deepEqual(relocated.conflicts, []);
  assert.deepEqual(relocated.supplements, []);
  assert.equal(relocated.samples.length, 3);
  // 解析得到的事件仍然严格不允许附带字段。
  assert.throws(() => parseEvent({
    frame: { from: 0, to: 1 }, payload: { from: 0, to: 1 }, checksum: '00000000',
    text: JSON.stringify({ ...sample('a', 1), extra: true }),
  }), /字段与协议不符/);
});

test('旧协议的身份冲突仍然致命，新版冲突才允许流继续', async () => {
  const valid = batch('x', day(8));
  const legacyConflict = [
    ...valid,
    begin('x', 1), sample('x', 1, { to: 11 }), end('x', 1),
  ];
  const { failure } = await scan(atEvery(wire(legacyConflict), 4), true);
  assert.equal(failure?.issue, 'identity-conflict');
});

test('v2 协议字段本身受校验：版本、能力清单和附带字段名都有边界', async () => {
  const badVersion = Buffer.concat([
    framed({ kind: 'begin', batch: 'b', district: 'north', observed: day(8), count: 0, version: 3, requires: [] }),
    framed({ kind: 'commit', batch: 'b', count: 0 }),
  ]);
  await assert.rejects(scan([badVersion]), /不支持的协议版本/);
  const badRequires = Buffer.concat([
    framed({ kind: 'begin', batch: 'b', district: 'north', observed: day(8), count: 0, version: 2, requires: ['a', 'a'] }),
    framed({ kind: 'commit', batch: 'b', count: 0 }),
  ]);
  await assert.rejects(scan([badRequires]), /能力声明重复/);
  const badExtraName = Buffer.concat([
    framed(v2Begin('b', 1)),
    framed({ ...sample('b', 1), 'bad name': 1 }),
    framed({ kind: 'commit', batch: 'b', count: 1 }),
  ]);
  await assert.rejects(scan([badExtraName]), /附带字段编号不合法/);
});

test('编码端同样执行 v2 语义，且任何分块宽度复算结果一致', async () => {
  const events: Event[] = [
    { kind: 'begin', batch: 'enc', district: 'north', observed: day(8), count: 1, version: 2, requires: [] },
    { ...sample('enc', 1), humidity: 7 } as unknown as Sample,
    { kind: 'commit', batch: 'enc', count: 1 },
  ];
  const bytes = encodeEvents(events);
  const narrow = await scan(atEvery(bytes, 1));
  const wide = await scan([bytes]);
  assert.equal(narrow.failure, null);
  assert.equal(narrow.ledger.fingerprint, wide.ledger.fingerprint);
  assert.equal(narrow.ledger.receipts[0].outcome, 'published');
  assert.equal(narrow.ledger.editions[0].samples[0].sample.extras?.humidity, 7);
});

test('隔离批次的收尾批次不符仍是协议错误，游标把隔离收据纳入已确认前缀', async () => {
  await scratch(async directory => {
    const opener = framed(v2Begin('wrong', 0, ['lidar']));
    const foreign = framed({ kind: 'commit', batch: 'other', count: 0 });
    const bytes = Buffer.concat([opener, foreign]);
    const { failure, ledger } = await scan(atEvery(bytes, 9), true);
    assert.equal(failure?.issue, 'batch');
    assert.equal(ledger.sequence, 0);
    // 正确收尾的隔离批次形成可恢复前缀，随后追加兼容批次可续接。
    const good = Buffer.concat([
      framed(v2Begin('box', 0, ['lidar'])),
      framed({ kind: 'commit', batch: 'box', count: 0 }),
    ]);
    const path = await material(directory, 'stream', good);
    const first = await scanFile(path, { chunk: 5, salvage: false });
    assert.equal(first.cursor.receipts, 1);
    assert.equal(first.ledger.receipts[0].outcome, 'quarantined');
    const suffix = wire(batch('tail', day(9)));
    const { appendFile } = await import('node:fs/promises');
    await appendFile(path, suffix);
    const resumed = await scanFile(path, { chunk: 3, resume: first.cursor, salvage: false });
    assert.equal(resumed.failure, null);
    assert.equal(resumed.cursor.receipts, 2);
    assert.deepEqual(resumed.newReceipts.map(row => row.batch), ['tail']);
  });
});

test('损坏帧不被隔离机制吞掉，仍按线路层错误停止', async () => {
  const opener = framed(v2Begin('wire', 0, ['lidar']));
  const broken = framed({ kind: 'commit', batch: 'wire', count: 0 });
  broken[broken.length - 4] ^= 0x01;
  const { failure } = await scan([Buffer.concat([opener, broken])], true);
  assert.equal(failure?.layer, 'wire');
  assert.equal(failure?.issue, 'checksum');
});

test('收据分页可按新结局筛选，证明仍固定到生成时的覆盖', async () => {
  await scratch(async directory => {
    const data = Buffer.concat([
      wire(intake('proven')),
      v2Batch('proven'),
      v2Batch('blocked', ['xray']),
      wire(batch('next', day(9))),
    ]);
    const path = await material(directory, 'stream', data);
    const parsed = await scanFile(path, { chunk: 11, salvage: false });
    const page = listReceipts(parsed.ledger, { after: 0, limit: 10,
      outcome: outcomeFor('quarantined') });
    assert.deepEqual(page.receipts.map(row => row.batch), ['blocked']);
    const proof = await certify(path, { district: 'north', sector: 'east', from: 0, to: 20 }, 5);
    const checked = await verifyCertificate(path, proof, 17);
    assert.equal(checked.verified, true);
    assert.equal(checked.batch, 'next');
  });
});
