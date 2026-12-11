import { deflateSync } from "node:zlib";

function chunk(type: string, data: Uint8Array): Buffer {
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length);
  output.write(type, 4, 4, "ascii");
  output.set(data, 8);
  let crc = 0xffffffff;
  for (const byte of output.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  output.writeUInt32BE((crc ^ 0xffffffff) >>> 0, output.length - 4);
  return output;
}

export function workplaceIcon(size: 180 | 512): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2; // RGB
  const stride = 1 + size * 3;
  const pixels = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const column = (x + 0.5) / size;
      const row = (y + 0.5) / size;
      const mark =
        (column >= 0.23 && column < 0.77 && row >= 0.64 && row < 0.75) ||
        (row >= 0.25 &&
          row < 0.64 &&
          ((column >= 0.23 && column < 0.34) ||
            (column >= 0.445 && column < 0.555 && row >= 0.4) ||
            (column >= 0.66 && column < 0.77)));
      pixels.writeUIntBE(mark ? 0x90b7ea : 0x101317, y * stride + 1 + x * 3, 3);
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
