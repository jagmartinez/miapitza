import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CategoryRail } from './CategoryRail';

const entries = [
    { id: 'top', name: 'Top' },
    { id: 1, name: '  Antipastos' },
    { id: 2, name: 'Platos\u00a0 Fuertes ' },
    { id: 3, name: 'Bebidas y Vinos' },
] as never;

describe('CategoryRail', () => {
    it('renders every category as a button with one pressed and tidy names', () => {
        const onSelect = vi.fn();
        render(<CategoryRail entries={entries} selected={2} onSelect={onSelect} />);
        const buttons = within(screen.getByRole('navigation', { name: 'Categorías' })).getAllByRole('button');
        expect(buttons.map((b) => b.textContent)).toEqual(['Top', 'Antipastos', 'Platos Fuertes', 'Bebidas y Vinos']);
        expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true', 'false']);
        for (const b of buttons) expect(b.querySelector('.rail-label')).not.toBeNull();
        fireEvent.click(buttons[1]);
        expect(onSelect).toHaveBeenCalledWith(1);
    });

    it('lays every button out the same: full width, left aligned, two lines at most, rail scrolls', () => {
        const css = readFileSync(resolve(__dirname, 'order.css'), 'utf8');
        const btn = css.match(/\n\.rail-btn\s*\{[^}]*\}/)?.[0] ?? '';
        expect(btn).toMatch(/width:\s*100%/);
        expect(btn).toMatch(/justify-content:\s*flex-start/);
        expect(btn).toMatch(/min-height:\s*52px/);
        expect(btn).toMatch(/flex:\s*none/);
        expect(css).toMatch(/\n\.rail-label\s*\{[^}]*-webkit-line-clamp:\s*2/);
        expect(css).toMatch(/\n\.rail\s*\{[^}]*overflow-y:\s*auto/);
        // Whole words: a word breaks only if it cannot fit a line on its own, and never hyphenated.
        const label = css.match(/\n\.rail-label\s*\{[^}]*\}/)?.[0] ?? '';
        expect(label).toMatch(/overflow-wrap:\s*break-word/);
        expect(label).not.toMatch(/overflow-wrap:\s*anywhere/);
        expect(label).toMatch(/hyphens:\s*none/);
        expect(label).toMatch(/word-break:\s*normal/);
        // Narrow padding and 13px text so "Antipastos", "Focaccias", "Ensaladas" fit a line.
        expect(btn).toMatch(/padding:\s*4px 6px/);
        expect(btn).toMatch(/font-size:\s*13px/);
        // The rail keeps its width (the product grid is not narrowed).
        expect(css).toMatch(/grid-template-columns:\s*clamp\(88px, 8vw, 112px\)/);
    });
});
