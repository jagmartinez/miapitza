import { describe, expect, it } from '@jest/globals';
import fs from 'fs';
import path from 'path';

const repoRoot = path.resolve(__dirname, '../../../..');
const serverFile = path.join(repoRoot, 'server/src/types/kitchen-print.ts');
const clientFile = path.join(repoRoot, 'client/src/printing/escpos/types.ts');

const body = (file: string): string => {
    // Lanza (no salta) si falta el archivo: el contrato debe poder verificarse siempre.
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    return text.split('\n').slice(1).join('\n');
};

describe('contrato de tipos de impresión de cocina', () => {
    it('el archivo del servidor es idéntico al del cliente salvo la primera línea', () => {
        expect(body(serverFile)).toBe(body(clientFile));
    });
});
