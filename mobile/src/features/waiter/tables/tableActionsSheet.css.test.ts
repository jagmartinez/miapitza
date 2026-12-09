import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(resolve(__dirname, f), 'utf8');

describe('table sheet confirm dialogs carry their own styles', () => {
    const source = read('TableActionsSheet.tsx');
    it('imports sheets.css itself (cash.css is lazy and may not be loaded)', () => {
        expect(source).toMatch(/^import '\.\/sheets\.css';$/m);
        expect(source).not.toMatch(/cash\.css/);
    });
    it('uses no class that only cash.css defines', () => {
        expect(source).not.toMatch(/cash-confirm|cash-sheet-actions/);
        expect(source.match(/className="sheet-confirm-actions"/g)).toHaveLength(2);
    });
    it('sheets.css lays out the dialog buttons', () => {
        expect(read('sheets.css')).toMatch(/\n\.sheet-confirm-actions\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\)/);
    });
});
