const table = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function block(type, body, flags = 0) {
  const header = Buffer.alloc(7 + body.length);
  header.writeUInt8(type, 2);
  header.writeUInt16LE(flags, 3);
  header.writeUInt16LE(header.length, 5);
  body.copy(header, 7);
  header.writeUInt16LE(crc32(header.subarray(2)) & 0xffff, 0);
  return header;
}

export function storedRar(entries) {
  const parts = [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), block(0x73, Buffer.alloc(6))];
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const body = Buffer.alloc(25 + name.length);
    body.writeUInt32LE(data.length, 0);
    body.writeUInt32LE(data.length, 4);
    body.writeUInt8(2, 8);
    body.writeUInt32LE(crc32(data), 9);
    body.writeUInt32LE(0, 13);
    body.writeUInt8(20, 17);
    body.writeUInt8(0x30, 18);
    body.writeUInt16LE(name.length, 19);
    body.writeUInt32LE(0x20, 21);
    name.copy(body, 25);
    parts.push(block(0x74, body, 0x8200), data);
  }
  parts.push(block(0x7b, Buffer.alloc(0)));
  return Buffer.concat(parts);
}
