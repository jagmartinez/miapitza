import { encode, type CodePage } from './codepages';
import { padLine, TICKET_WIDTH } from './text';

export interface EscPosConfig {
    codePage: CodePage;
    /** Table number sent with ESC t (varies per printer model). */
    codePageIndex: number;
}

const ESC = 0x1b;
const GS = 0x1d;

/** Chainable ESC/POS byte builder. Text is expected to have gone through ticketText already. */
export class EscPosBuilder {
    private parts: number[] = [];
    constructor(private cfg: EscPosConfig) {}

    private raw(...b: number[]) {
        this.parts.push(...b);
        return this;
    }
    init() {
        return this.raw(ESC, 0x40, ESC, 0x74, this.cfg.codePageIndex);
    }
    align(a: 'left' | 'center' | 'right') {
        return this.raw(ESC, 0x61, a === 'left' ? 0 : a === 'center' ? 1 : 2);
    }
    bold(on: boolean) {
        return this.raw(ESC, 0x45, on ? 1 : 0);
    }
    size(s: 'normal' | 'double') {
        return this.raw(GS, 0x21, s === 'double' ? 0x11 : 0x00);
    }
    invert(on: boolean) {
        return this.raw(GS, 0x42, on ? 1 : 0);
    }
    text(s: string) {
        return this.raw(...encode(s, this.cfg.codePage), 0x0a);
    }
    line(l: string, r: string) {
        return this.text(padLine(l, r));
    }
    rule(ch: '-' | '=') {
        return this.text(ch.repeat(TICKET_WIDTH));
    }
    feed(n: number) {
        return this.raw(ESC, 0x64, Math.max(0, Math.min(255, Math.floor(n))));
    }
    /** Partial cut after feeding the paper past the blade. */
    cut() {
        return this.raw(GS, 0x56, 0x42, 0x00);
    }
    bytes(): Uint8Array {
        return Uint8Array.from(this.parts);
    }
}
