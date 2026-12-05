import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, link, unlink, type FileHandle } from "node:fs/promises";

const MAGIC = Buffer.from("ZHIXU-BACKUP-V1\n");
const IV_BYTES = 12,
  TAG_BYTES = 16;
async function writeAll(handle: FileHandle, data: Uint8Array) {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(
      data,
      offset,
      data.length - offset,
    );
    if (!bytesWritten) throw new Error("备份写入未完成");
    offset += bytesWritten;
  }
}
export function parseBackupKey(text: string) {
  const value = text.trim(),
    decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== value)
    throw new Error("备份加密密钥格式不正确");
  return decoded;
}
export function newBackupKey() {
  return randomBytes(32).toString("base64") + "\n";
}

export async function encryptBackup(
  input: AsyncIterable<Uint8Array>,
  output: string,
  key: Buffer,
  associatedData: string,
) {
  if (key.length !== 32) throw new Error("备份加密密钥格式不正确");
  const handle = await open(output, "wx", 0o600);
  const iv = randomBytes(IV_BYTES),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(associatedData));
  const plainHash = createHash("sha256"),
    encryptedHash = createHash("sha256");
  let bytes = 0,
    succeeded = false;
  async function* envelope() {
    yield MAGIC;
    yield iv;
    for await (const chunk of input) {
      plainHash.update(chunk);
      const encrypted = cipher.update(chunk);
      if (encrypted.length) yield encrypted;
    }
    const tail = cipher.final();
    if (tail.length) yield tail;
    yield cipher.getAuthTag();
  }
  async function* measured() {
    for await (const chunk of envelope()) {
      bytes += chunk.length;
      encryptedHash.update(chunk);
      yield chunk;
    }
  }
  try {
    for await (const chunk of measured()) await writeAll(handle, chunk);
    await handle.sync();
    succeeded = true;
    return {
      sha256: encryptedHash.digest("hex"),
      plaintextSha256: plainHash.digest("hex"),
      bytes,
    };
  } finally {
    await handle.close();
    if (!succeeded) await unlink(output).catch(() => {});
  }
}

/** A failed tag/hash never publishes the plaintext; an existing destination is preserved. */
export async function decryptBackup(
  input: string,
  output: string,
  key: Buffer,
  associatedData: string,
  expected: { sha256: string; plaintextSha256: string; bytes: number },
) {
  if (key.length !== 32) throw new Error("备份加密密钥格式不正确");
  const meta = await lstat(input);
  if (
    !meta.isFile() ||
    meta.isSymbolicLink() ||
    meta.size !== expected.bytes ||
    meta.size < MAGIC.length + IV_BYTES + TAG_BYTES
  )
    throw new Error("备份文件大小或类型不正确");
  const inputHandle = await open(input, "r"),
    header = Buffer.alloc(MAGIC.length + IV_BYTES),
    tag = Buffer.alloc(TAG_BYTES);
  try {
    await inputHandle.read(header, 0, header.length, 0);
    await inputHandle.read(tag, 0, tag.length, meta.size - TAG_BYTES);
  } finally {
    await inputHandle.close();
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC))
    throw new Error("备份格式不支持");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    header.subarray(MAGIC.length),
  );
  decipher.setAAD(Buffer.from(associatedData));
  decipher.setAuthTag(tag);
  const encryptedHash = createHash("sha256").update(header),
    plainHash = createHash("sha256");
  const temporary = output + "." + randomUUID() + ".partial";
  const outputHandle = await open(temporary, "wx", 0o600);
  let published = false;
  async function* plaintext() {
    const end = meta.size - TAG_BYTES - 1;
    if (end >= header.length) {
      for await (const chunk of createReadStream(input, {
        start: header.length,
        end,
      })) {
        encryptedHash.update(chunk);
        const plain = decipher.update(chunk);
        plainHash.update(plain);
        yield plain;
      }
    }
    const tail = decipher.final();
    plainHash.update(tail);
    if (tail.length) yield tail;
    encryptedHash.update(tag);
  }
  try {
    for await (const chunk of plaintext()) await writeAll(outputHandle, chunk);
    if (
      encryptedHash.digest("hex") !== expected.sha256 ||
      plainHash.digest("hex") !== expected.plaintextSha256
    )
      throw new Error("备份校验值不一致");
    await outputHandle.sync();
    await outputHandle.close();
    await link(temporary, output);
    published = true;
  } finally {
    await outputHandle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
  if (!published) throw new Error("备份无法发布到恢复目录");
}
