/** Lee el cuerpo sin pasar de `max` bytes: rechaza por content-length y corta el stream al excederse. */
export async function readCapped(r: globalThis.Response, max: number): Promise<string> {
  const tooBig = () => new Error('documento demasiado grande');
  const len = Number(r.headers?.get('content-length'));
  if (Number.isFinite(len) && len > max) { await r.body?.cancel().catch(() => {}); throw tooBig(); }
  if (!r.body) {
    const t = await r.text();
    if (Buffer.byteLength(t) > max) throw tooBig();
    return t;
  }
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw tooBig(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
