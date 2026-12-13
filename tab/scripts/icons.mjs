import { crc32, deflateSync } from 'node:zlib';

function uint32(n) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}
function chunk(name, data) {
  const body = Buffer.concat([Buffer.from(name),data]);
  return Buffer.concat([uint32(data.length),body,uint32(crc32(body))]);
}

// Draw the same C + dot as the tab logomark in both package sizes. Supersample
// the outline so that the white edges retain alpha on dark and light rails.
export function icon(outline) {
  const size = outline ? 32 : 192;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  let offset = 0;
  for (let y = 0; y < size; y++) {
    offset++;
    for (let x = 0; x < size; x++) {
      let letter = 0;
      let dot = 0;
      for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) {
        const u = ((x + (dx+.5)/4) / size - .5) * (outline ? 38 : 48);
        const v = ((y + (dy+.5)/4) / size - .5) * (outline ? 38 : 48);
        const r = Math.hypot(u,v);
        if (Math.hypot(u-12,v)<(outline ? 2.4 : 3.7)) dot++;
        else if (r<=16 && r>=(outline ? 12.5 : 8.2) && u<Math.abs(v)*1.3) letter++;
      }
      if (outline) {
        raw.set([255,255,255,Math.round((letter+dot)*255/16)],offset);
      } else {
        const rgb = [16,77,66].map((v,i) => Math.round((v*(16-letter-dot)+255*letter+[255,170,108][i]*dot)/16));
        raw.set([...rgb,255],offset);
      }
      offset+=4;
    }
  }
  const header = Buffer.concat([uint32(size), uint32(size), Buffer.from([8,6,0,0,0])]);
  return Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))
  ]);
}
