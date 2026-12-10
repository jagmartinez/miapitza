import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(resolve(__dirname, f), 'utf8');

describe('table sheet confirm dialogs carry their own styles', () => {
    const source = read('TableActionsSheet.tsx');
    // The "Imprimir cuenta" confirmation is shared with the order screen.
    const bill = read('BillConfirm.tsx');
    it('imports sheets.css itself (cash.css is lazy and may not be loaded)', () => {
        for (const s of [source, bill]) {
            expect(s).toMatch(/^import '\.\/sheets\.css';$/m);
            expect(s).not.toMatch(/cash\.css/);
        }
    });
    it('uses no class that only cash.css defines', () => {
        for (const s of [source, bill]) expect(s).not.toMatch(/cash-confirm|cash-sheet-actions/);
        expect(source.match(/className="sheet-confirm-actions"/g)).toHaveLength(1);
        expect(bill.match(/className="sheet-confirm-actions"/g)).toHaveLength(1);
        expect(source).toMatch(/<BillConfirm\s/);
    });
    it('sheets.css lays out the dialog buttons', () => {
        expect(read('sheets.css')).toMatch(/\n\.sheet-confirm-actions\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\)/);
    });
});
