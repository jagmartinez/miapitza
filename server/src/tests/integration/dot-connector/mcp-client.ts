import request from 'supertest';
import type { Express } from 'express';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';

/**
 * Cliente MCP mínimo sobre supertest para `/mcp` sin estado (porte de
 * `spikes/dot-mcp/test/mcp-client.ts`): cada llamada es un POST
 * independiente, sin `mcp-session-id`; la respuesta llega por SSE y el
 * servidor cierra el stream al responder, así que se lee el cuerpo completo.
 * No es un archivo de prueba.
 */

/** Mensajes JSON-RPC de los eventos `data:` de un cuerpo SSE completo. */
export function parseSse(text: string): any[] {
    const out: any[] = [];
    for (const ev of text.split(/\r?\n\r?\n/)) {
        const data = ev.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (data) out.push(JSON.parse(data));
    }
    return out;
}

const rawText = (res: any, cb: (err: Error | null, body: string) => void) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => { data += chunk; });
    res.on('end', () => cb(null, data));
};

export interface RpcResult {
    status: number;
    headers: Record<string, string>;
    text: string;
    messages: any[];
    /** Respuesta (tiene result o error) al id de la petición. */
    response: any;
}

export class McpHttpClient {
    private nextId = 1;
    constructor(private readonly app: Express, private token?: string) {}

    useToken(t: string | undefined) { this.token = t; }

    post(body: unknown) {
        let r = request(this.app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .set('Content-Type', 'application/json')
            .set('mcp-protocol-version', LATEST_PROTOCOL_VERSION);
        if (this.token) r = r.set('Authorization', `Bearer ${this.token}`);
        return r.buffer(true).parse(rawText).send(JSON.stringify(body));
    }

    async rpc(method: string, params: unknown = {}): Promise<RpcResult> {
        const id = this.nextId++;
        const res = await this.post({ jsonrpc: '2.0', id, method, params });
        const text = typeof res.body === 'string' ? res.body : res.text ?? '';
        const isSse = String(res.headers['content-type'] ?? '').includes('text/event-stream');
        const messages = isSse ? parseSse(text) : (text ? [JSON.parse(text)] : []);
        const response = messages.find(m => m && m.id === id && ('result' in m || 'error' in m));
        return { status: res.status, headers: res.headers as Record<string, string>, text, messages, response };
    }

    initialize() {
        return this.rpc('initialize', {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'dot-e2e', version: '1' },
        });
    }

    notify(method: string, params: unknown = {}) {
        return this.post({ jsonrpc: '2.0', method, params });
    }

    listTools() { return this.rpc('tools/list'); }

    callTool(name: string, args: Record<string, unknown> = {}) {
        return this.rpc('tools/call', { name, arguments: args });
    }
}
