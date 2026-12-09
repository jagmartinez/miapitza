import fs from 'node:fs';
import path from 'node:path';

/** Estado del spike en un JSON; cada set escribe de forma síncrona (sobrevive redeploys). */
export class SpikeStore {
  private data: Record<string, unknown> = {};

  constructor(private readonly file: string) {
    try {
      this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e: any) {
      if (e?.code !== 'ENOENT') console.error(JSON.stringify({ event: 'store_load_error', error: String(e) }));
    }
  }

  get<T>(key: string): T | undefined {
    return this.data[key] as T | undefined;
  }

  set(key: string, v: unknown): void {
    this.data[key] = v;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }
}
