import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(resolve(__dirname, f), 'utf8');

describe('ticket layout on short screens', () => {
    const ticket = read('ticket.css');
    it('keeps a minimum list height', () => {
        expect(ticket).toMatch(/\n\.vlist\s*\{[^}]*min-height:\s*140px/);
    });
    it('lets the panel scroll', () => {
        expect(read('order.css')).toMatch(/\n\.ticket\s*\{[^}]*overflow-y:\s*auto/);
    });
    it('keeps the footer visible in the short-height media rule', () => {
        expect(ticket).toMatch(/@media \(max-height: 480px\)\s*\{[\s\S]*\.ticket-foot\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*0/);
    });
});

describe('order screen layout on the landscape tablet', () => {
    const order = read('order.css');
    const ticket = read('ticket.css');
    it('gives the ticket aside at least 380px and ~38% of the width', () => {
        expect(order).toMatch(/\n\.pos-body\s*\{[^}]*grid-template-columns:[^;]*clamp\(380px, 38%, 520px\)/);
    });
    it('keeps portrait / narrow screens from overflowing', () => {
        expect(order).toMatch(/@media \(max-width: 899px\)\s*\{\s*\.pos-body\s*\{[^}]*minmax\(0, 1fr\)/);
    });
    it('wraps the seat chips instead of scrolling them sideways, with 44px touch targets', () => {
        const chips = ticket.match(/\n\.seat-bar-chips\s*\{[^}]*\}/)?.[0] ?? '';
        expect(chips).toMatch(/flex-wrap:\s*wrap/);
        expect(chips).not.toMatch(/overflow-x/);
        expect(ticket).toMatch(/\n\.seat-chip\s*\{[^}]*min-height:\s*44px/);
    });
});

describe('full ticket action cell', () => {
    it('lays the note button and "Silla" side by side on one line (the row is 56px)', () => {
        const css = read('ticket.css');
        const cell = css.match(/\n\.frow-action\s*\{[^}]*\}/)?.[0] ?? '';
        expect(cell).toMatch(/display:\s*flex/);
        expect(cell).toMatch(/flex-wrap:\s*nowrap/);
        expect(cell).toMatch(/align-items:\s*center/);
        expect(cell).toMatch(/justify-content:\s*flex-end/);
        expect(css).toMatch(/\n\.frow-action \.trow-note\s*\{[^}]*margin-right:\s*0/);
    });
});
