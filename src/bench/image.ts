import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

export type Color = readonly [number, number, number];

// 5x7 glyphs, one number per row.
const glyphs: Record<string, number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0], '.': [0, 0, 0, 0, 0, 12, 12], '-': [0, 0, 0, 31, 0, 0, 0], '$': [4, 15, 20, 14, 5, 30, 4],
  '0': [14, 17, 19, 21, 25, 17, 14], '1': [4, 12, 4, 4, 4, 4, 14], '2': [14, 17, 1, 2, 4, 8, 31], '3': [31, 2, 4, 2, 1, 17, 14],
  '4': [2, 6, 10, 18, 31, 2, 2], '5': [31, 16, 30, 1, 1, 17, 14], '6': [6, 8, 16, 30, 17, 17, 14], '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14], '9': [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14], D: [28, 18, 17, 17, 17, 18, 28],
  E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16], G: [14, 17, 16, 23, 17, 17, 15], H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14], J: [7, 2, 2, 2, 2, 18, 12], K: [17, 18, 20, 24, 20, 18, 17], L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17], N: [17, 17, 25, 21, 19, 17, 17], O: [14, 17, 17, 17, 17, 17, 14], P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17], S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14], V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 21, 10], X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 17, 10, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31],
};

/** A minimal drawing surface that encodes identically on every machine. */
export class Picture {
  private readonly pixels: Buffer;
  constructor(readonly width: number, readonly height: number) { this.pixels = Buffer.alloc(width * height * 3, 255); }

  rect(x: number, y: number, width: number, height: number, color: Color) {
    for (let row = Math.max(0, y); row < Math.min(this.height, y + height); row++) {
      for (let column = Math.max(0, x); column < Math.min(this.width, x + width); column++) this.pixels.set(color, (row * this.width + column) * 3);
    }
  }

  circle(x: number, y: number, radius: number, color: Color) {
    for (let row = -radius; row <= radius; row++) {
      const half = Math.floor(Math.sqrt(radius * radius - row * row));
      this.rect(x - half, y + row, half * 2 + 1, 1, color);
    }
  }

  text(value: string, x: number, y: number, scale: number, color: Color = [20, 20, 20]) {
    for (const [index, character] of [...value.toUpperCase()].entries()) {
      const glyph = glyphs[character];
      if (!glyph) throw new Error('No glyph for ' + character);
      glyph.forEach((bits, row) => {
        for (let column = 0; column < 5; column++) {
          if (bits >> (4 - column) & 1) this.rect(x + (index * 6 + column) * scale, y + row * scale, scale, scale, color);
        }
      });
    }
  }

  /** The encoded image, and a hash of its pixels. */
  encode() {
    return { image: this.dataUrl(), imageId: createHash('sha256').update(this.width + 'x').update(this.pixels).digest('hex') };
  }

  private dataUrl() {
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(crc32(body), body.length + 4);
      return out;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(this.width, 0);
    header.writeUInt32BE(this.height, 4);
    header.set([8, 2], 8);
    const stride = this.width * 3, rows = Buffer.alloc((stride + 1) * this.height);
    for (let row = 0; row < this.height; row++) this.pixels.copy(rows, row * (stride + 1) + 1, row * stride, (row + 1) * stride);
    return 'data:image/png;base64,' + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
  }
}
