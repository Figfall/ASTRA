
const sampleRate = 24_000;
const packetFrames = 960;
const packetBytes = packetFrames * 2;

function u16(...values) {
  const out = Buffer.allocUnsafe(values.length * 2);
  values.forEach((value, index) => out.writeUInt16BE(value, index * 2));
  return out;
}

function u32(...values) {
  const out = Buffer.allocUnsafe(values.length * 4);
  values.forEach((value, index) => out.writeUInt32BE(value, index * 4));
  return out;
}

function box(type, ...body) {
  const bytes = body.reduce((sum, part) => sum + part.length, 8);
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(bytes);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, ...body], bytes);
}

function fullBox(type, version, flags, ...body) {
  return box(type, u32(version * 0x1000000 + flags), ...body);
}

const unity = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

function streamInfo() {
  const info = Buffer.alloc(34);
  info.writeUInt16BE(packetFrames, 0);
  info.writeUInt16BE(packetFrames, 2);
  // Total sample count and whole-stream checksum are unknown until EOS.
  info.writeBigUInt64BE((BigInt(sampleRate) << 44n) | (15n << 36n), 10);
  return Buffer.concat([Buffer.of(0x80, 0, 0, info.length), info]);
}

function initSegment() {
  const ftyp = box('ftyp', Buffer.from('iso5'), u32(0x200), Buffer.from('iso6mp41'));
  const header = fullBox('mvhd', 0, 0, u32(0, 0, 1000, 0, 0x10000),
    u16(0x100, 0), u32(0, 0), unity, u32(0, 0, 0, 0, 0, 0, 2));
  const track = fullBox('tkhd', 0, 3, u32(0, 0, 1, 0, 0, 0, 0), u16(0, 0, 0x100, 0), unity, u32(0, 0));
  const media = fullBox('mdhd', 0, 0, u32(0, 0, sampleRate, 0), u16(0x55c4, 0));
  const handler = fullBox('hdlr', 0, 0, u32(0), Buffer.from('soun'), u32(0, 0, 0), Buffer.from('SoundHandler\0'));
  const sound = fullBox('smhd', 0, 0, u16(0, 0));
  const refs = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const entry = Buffer.alloc(28);
  entry.writeUInt16BE(1, 6);
  entry.writeUInt16BE(1, 16);
  entry.writeUInt16BE(16, 18);
  entry.writeUInt32BE(sampleRate * 65536, 24);
  const codec = box('fLaC', entry, fullBox('dfLa', 0, 0, streamInfo()));
  const table = box('stbl', fullBox('stsd', 0, 0, u32(1), codec), fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)), fullBox('stsz', 0, 0, u32(0, 0)), fullBox('stco', 0, 0, u32(0)));
  const movie = box('moov', header, box('trak', track, box('mdia', media, handler, box('minf', sound, refs, table))),
    box('mvex', fullBox('trex', 0, 0, u32(1, 1, 0, 0, 0))));
  return Buffer.concat([ftyp, movie]);
}

function crcTable(width, polynomial) {
  const top = 1 << (width - 1);
  const mask = (1 << width) - 1;
  return Uint16Array.from({ length: 256 }, (_, byte) => {
    let value = byte << (width - 8);
    for (let bit = 0; bit < 8; bit++) value = ((value << 1) ^ (value & top ? polynomial : 0)) & mask;
    return value;
  });
}
const crc8 = crcTable(8, 0x07);
const crc16 = crcTable(16, 0x8005);

function crc(bytes, table, width) {
  let value = 0;
  for (const byte of bytes) value = ((value << 8) & ((1 << width) - 1)) ^ table[(value >> (width - 8)) ^ byte];
  return value;
}

function codedFrameNumber(value) {
  if (value > 0x7fffffff) throw new RangeError('FLAC frame number exceeds the fixed-block limit');
  if (value < 0x80) return Buffer.of(value);
  let length = 2;
  for (let limit = 0x800; value >= limit; limit *= 32) length++;
  const code = Buffer.allocUnsafe(length);
  for (let index = length - 1; index > 0; index--) {
    code[index] = 0x80 | (value & 0x3f);
    value >>>= 6;
  }
  code[0] = ((0xff << (8 - length)) & 0xff) | value;
  return code;
}

function encodeFrame(pcm, index) {
  // Fixed blocking, explicit 16-bit block count, mono, signed PCM16.
  const head = Buffer.concat([Buffer.of(0xff, 0xf8, 0x70, 0x08), codedFrameNumber(index), u16(pcm.length / 2 - 1)]);
  const payload = Buffer.concat([head, Buffer.of(crc(head, crc8, 8), 0x02), Buffer.from(pcm).swap16()]);
  return Buffer.concat([payload, u16(crc(payload, crc16, 16))]);
}

function fragment(pcm, index) {
  const flac = encodeFrame(pcm, index);
  const seq = fullBox('mfhd', 0, 0, u32(index + 1));
  const track = fullBox('tfhd', 0, 0x020000, u32(1));
  const when = Buffer.allocUnsafe(8);
  when.writeBigUInt64BE(BigInt(index) * BigInt(packetFrames));
  const time = fullBox('tfdt', 1, 0, when);
  const run = fullBox('trun', 0, 0x000301, u32(1, 0, pcm.length / 2, flac.length));
  run.writeInt32BE(24 + seq.length + track.length + time.length + run.length, 16);
  return Buffer.concat([box('moof', seq, box('traf', track, time, run)), box('mdat', flac)]);
}

function createFlacMp4Muxer() {
  let pending = Buffer.alloc(0);
  let packet = 0;
  let ended = false;
  return {
    init: initSegment(),
    push(bytes) {
      if (ended) throw new Error('FLAC stream ended');
      const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      const data = pending.length ? Buffer.concat([pending, input]) : input;
      const output = [];
      let at = 0;
      for (; at + packetBytes <= data.length; at += packetBytes) {
        output.push(fragment(data.subarray(at, at + packetBytes), packet++));
      }
      pending = Buffer.from(data.subarray(at));
      return output;
    },
    finish() {
      if (ended) return [];
      ended = true;
      if (pending.length % 2) throw new Error('Incomplete PCM16 sample');
      const output = pending.length ? [fragment(pending, packet)] : [];
      pending = Buffer.alloc(0);
      return output;
    },
  };
}

module.exports = { createFlacMp4Muxer, sampleRate, packetFrames };
