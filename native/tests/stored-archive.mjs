import { crc32 } from "node:zlib";

// Contiguous, uncompressed entries. The 2.x transfer reader rejects data descriptors.
export function archive(entries) {
  const local = [], index = [];
  let offset = 0;
  for (const [entry,payload] of entries) {
    const name = Buffer.from(entry);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(0x800,6);
    header.writeUInt16LE(0x5821,12);
    header.writeUInt32LE(crc32(payload),14);
    header.writeUInt32LE(payload.length,18);
    header.writeUInt32LE(payload.length,22);
    header.writeUInt16LE(name.length,26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20,4);
    header.copy(record,6,4,30);
    record.writeUInt32LE(offset,42);
    local.push(header,name,payload);
    index.push(record,name);
    offset += header.length + name.length + payload.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length,8);
  end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(directory.length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}
