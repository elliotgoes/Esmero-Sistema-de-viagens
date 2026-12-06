import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const iconPath = fileURLToPath(new URL('./voyagecore.ico', import.meta.url));

function chunk(type: string, data: Buffer): Buffer {
  const contents = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(contents));
  return Buffer.concat([length, contents, checksum]);
}

function compass(x: number, y: number): [number, number, number, number] {
  const corner = Math.hypot(Math.max(Math.abs(x) - 0.33, 0), Math.max(Math.abs(y) - 0.33, 0));
  if (corner > 0.15) return [0, 0, 0, 0];
  const radius = Math.hypot(x, y);
  const axis = (x - y) / Math.SQRT2;
  const cross = Math.abs(x + y) / Math.SQRT2;
  if (cross < 0.11 * (1 - Math.abs(axis) / 0.34)) {
    return axis > 0 ? [255, 255, 255, 255] : [125, 211, 252, 255];
  }
  if (Math.abs(radius - 0.316) < 0.018) return [172, 222, 249, 255];
  return [15, 76, 129, 255];
}

function png(size: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = 1 + size * 4;
  const rows = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const channels = [0, 0, 0, 0];
      for (const dy of [0.125, 0.375, 0.625, 0.875]) {
        for (const dx of [0.125, 0.375, 0.625, 0.875]) {
          const [r, g, b, a] = compass((x + dx) / size - 0.5, (y + dy) / size - 0.5);
          if (a) {
            channels[0]! += r;
            channels[1]! += g;
            channels[2]! += b;
            channels[3]! += 1;
          }
        }
      }
      const offset = y * stride + 1 + x * 4;
      const samples = channels[3]!;
      if (samples) {
        for (let i = 0; i < 3; i++) rows[offset + i] = Math.round(channels[i]! / samples);
        rows[offset + 3] = Math.round(255 * samples / 16);
      }
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function generateIcon(destination = iconPath): string {
  const sizes = [32, 64];
  const images = sizes.map(png);
  const directory = Buffer.alloc(6 + sizes.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let imageOffset = directory.length;
  for (const [index, image] of images.entries()) {
    const entry = 6 + index * 16;
    directory[entry] = sizes[index]!;
    directory[entry + 1] = sizes[index]!;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(image.length, entry + 8);
    directory.writeUInt32LE(imageOffset, entry + 12);
    imageOffset += image.length;
  }
  fs.writeFileSync(destination, Buffer.concat([directory, ...images]));
  return destination;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(generateIcon());
}
