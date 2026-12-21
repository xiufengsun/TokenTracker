export async function limitedText(req: Request, limit: number) {
  if (Number(req.headers.get("content-length")) > limit) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  let buffer = new Uint8Array(0);
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      const end = length + part.value.byteLength;
      if (end > limit) {
        await reader.cancel().catch(() => void 0);
        return null;
      }
      if (end > buffer.length) {
        const larger = new Uint8Array(
          Math.min(limit, Math.max(end, 4096, buffer.length * 2)),
        );
        larger.set(buffer.subarray(0, length));
        buffer = larger;
      }
      buffer.set(part.value, length);
      length = end;
    }
    return new TextDecoder().decode(buffer.subarray(0, length));
  } finally {
    reader.releaseLock();
  }
}
