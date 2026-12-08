import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';

/** Lector SSE incremental: permite leer mensajes mientras el stream sigue abierto. */
export class Sse {
  private buf = '';
  private queue: any[] = [];
  private done = false;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private dec = new TextDecoder();
  constructor(res: Response) { this.reader = res.body!.getReader(); }
  async next(): Promise<any> {
    while (!this.queue.length) {
      if (this.done) throw new Error('stream cerrado sin más mensajes');
      const { value, done } = await this.reader.read();
      if (done) { this.done = true; continue; }
      this.buf += this.dec.decode(value, { stream: true });
      let i: number;
      while ((i = this.buf.indexOf('\n\n')) >= 0) {
        const ev = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        const data = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (data) this.queue.push(JSON.parse(data));
      }
    }
    return this.queue.shift();
  }
  /** Siguiente mensaje que sea respuesta (tiene result o error), no petición del servidor. */
  async nextResponse(): Promise<any> {
    for (;;) { const m = await this.next(); if (!('method' in m)) return m; }
  }
  cancel() { return this.reader.cancel().catch(() => {}); }
}

export class Client {
  sessionId?: string;
  private nextId = 1;
  constructor(private tok: string, private readonly url: string) {}
  headers(): Record<string, string> {
    const h: Record<string, string> = {
      authorization: `Bearer ${this.tok}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
    };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    return h;
  }
  useToken(t: string) { this.tok = t; }
  post(body: unknown) { return fetch(this.url, { method: 'POST', headers: this.headers(), body: JSON.stringify(body) }); }
  async rpc(method: string, params: unknown = {}): Promise<{ res: Response; sse: Sse }> {
    const res = await this.post({ jsonrpc: '2.0', id: this.nextId++, method, params });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    return { res, sse: new Sse(res) };
  }
  async init(capabilities: Record<string, unknown> = {}) {
    const { res, sse } = await this.rpc('initialize', { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities, clientInfo: { name: 'test', version: '1' } });
    this.sessionId = res.headers.get('mcp-session-id') ?? undefined;
    expect(this.sessionId).toBeTruthy();
    const r = await sse.nextResponse();
    const n = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(n.status).toBe(202);
    return r.result;
  }
  async callTool(name: string, args: unknown) {
    const { sse } = await this.rpc('tools/call', { name, arguments: args });
    return (await sse.nextResponse()).result;
  }
}

