import { crc32, deflateSync } from "node:zlib";

// Two colorways with identical silhouettes, larger than the 384px thumbnail
// bound. Distinct full/thumbnail hashes catch the wrong side or a stale image.
export function dressPng(coral) {
  const width = 480, height = 600;
  const [fabric,shadow,ribbon,paper] = coral
    ? [0xde6377,0xad3d62,0x683348,0xffeee4] : [0x4678d8,0x354d9c,0x22315e,0xe7f2ff];
  const ivory = 0xfffbef;
  const rgb = (x,y) => {
    const u = Math.abs(x-240);
    if (y>96 && y<315 && u<70+(y-96)*0.28 && u>30+(y-96)*0.25)
      return y>288 ? ivory : shadow;
    if (y>=84 && y<262 && u<90-(y-84)*0.12) {
      if (y<151 && u<(151-y)*1.03) return ivory;
      if (y>=122 && y<181 && u<37 && Math.abs(y-149)<7+0.45*u) return ribbon;
      if (y>236) return u<10 ? 0xeab956 : ribbon;
      if (u<5 && (y===183 || y===210)) return ivory;
      return fabric;
    }
    const hem = 509-0.0008*u*u;
    const span = 67+(y-262)*0.51;
    if (y>=262 && y<hem && u<span) {
      if (hem-y<17 || (hem-y>27 && hem-y<32)) return ivory;
      return (u/span*5)%1>0.7 ? shadow : fabric;
    }
    if (Math.abs(u-163)+Math.abs(y-134)*0.66<14 || Math.abs(u-195)+Math.abs(y-219)*0.6<9) return 0xeab956;
    return paper;
  };
  const stride = width*3+1;
  const rows = Buffer.alloc(height*stride);
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) rows.writeUIntBE(rgb(x,y),y*stride+1+x*3,3);
  const chunk = (type,data) => {
    const block = Buffer.alloc(12+data.length);
    block.writeUInt32BE(data.length);
    block.write(type,4);
    data.copy(block,8);
    block.writeUInt32BE(crc32(block.subarray(4,-4)),block.length-4);
    return block;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height,4);
  header.set([8,2],8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),chunk("IHDR",header),
    chunk("IDAT",deflateSync(rows)),chunk("IEND",Buffer.alloc(0))]);
}
