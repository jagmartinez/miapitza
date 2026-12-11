import { describe, expect, it } from 'vitest';
import { DEFAULT_CODEPAGE_INDEX, DOUBLE_WIDTH, EscPosBuilder, TICKET_WIDTH, encode, padLine, ticketText, wrap } from './index';

const b = () => new EscPosBuilder({ codePage: 'CP850', codePageIndex: 2 });

describe('escpos', () => {
    it('init + página de códigos', () => {
        expect([...b().init().bytes()]).toEqual([0x1b, 0x40, 0x1b, 0x74, 2]);
    });
    it('corte parcial con avance', () => {
        expect([...b().cut().bytes()].slice(-4)).toEqual([0x1d, 0x56, 0x42, 0x00]);
    });
    it('negrita, doble, invertido, alineado', () => {
        expect([...b().bold(true).bytes()]).toEqual([0x1b, 0x45, 1]);
        expect([...b().size('double').bytes()]).toEqual([0x1d, 0x21, 0x11]);
        expect([...b().invert(true).bytes()]).toEqual([0x1d, 0x42, 1]);
        expect([...b().align('center').bytes()]).toEqual([0x1b, 0x61, 1]);
    });
    it('texto, línea, regla y avance', () => {
        expect([...b().text('A').bytes()]).toEqual([0x41, 0x0a]);
        expect(b().line('Total', '12.50').bytes()).toHaveLength(49);
        expect(b().rule('=').bytes()).toHaveLength(49);
        expect([...b().feed(3).bytes()]).toEqual([0x1b, 0x64, 3]);
    });
    it('codifica acentos en CP850', () => {
        expect([...encode('ñá', 'CP850')]).toEqual([0xa4, 0xa0]);
    });
    it('codifica en WPC1252', () => {
        expect([...encode('ñá', 'WPC1252')]).toEqual([0xf1, 0xe1]);
    });
    it('€ y ¿¡ por página; lo no imprimible es ?', () => {
        expect([...encode('€', 'CP858')]).toEqual([0xd5]);
        expect([...encode('€', 'WPC1252')]).toEqual([0x80]);
        expect([...encode('€', 'CP850')]).toEqual([0x3f]);
        expect([...encode('¿¡', 'CP850')]).toEqual([0xa8, 0xad]);
        expect([...encode('🔥', 'CP850')]).toEqual([0x3f]);
        expect([...encode('a\nb', 'CP850')]).toEqual([0x61, 0x0a, 0x62]);
    });
    it('índices por defecto y anchos', () => {
        expect(DEFAULT_CODEPAGE_INDEX).toEqual({ CP850: 2, WPC1252: 16, CP858: 19 });
        expect([TICKET_WIDTH, DOUBLE_WIDTH]).toEqual([48, 24]);
    });
    it('padLine rellena a 48', () => {
        expect(padLine('Total', '12.50')).toHaveLength(48);
        expect(padLine('x'.repeat(60), '1.00')).toHaveLength(48);
    });
    it('conserva ¿¡ y € según página', () => {
        expect(ticketText('¿Sí? ¡Ya! 5€')).toBe('¿Sí? ¡Ya! 5E');
        expect(ticketText('5€', 'CP858')).toBe('5€');
        expect(ticketText('5€', 'WPC1252')).toBe('5€');
        expect(ticketText('5€', 'CP850')).toBe('5E');
    });
    it('envuelve líneas largas y translitera', () => {
        const lines = wrap(ticketText('Pizza cuatro quesos con orilla rellena y extra de jalapeños 🔥 sin cebolla'));
        expect(lines.every((l) => l.length <= 48)).toBe(true);
        expect(lines.join(' ')).not.toMatch(/[^\x20-\x7eñÑáéíóúÁÉÍÓÚ·]/);
        expect(lines[0].endsWith(' ')).toBe(false);
    });
    it('wrap parte palabras largas sin espacios sobrantes', () => {
        const lines = wrap('x'.repeat(50) + ' ab', 48);
        expect(lines).toEqual(['x'.repeat(48), 'xx ab']);
    });
    it('extras de revisión: padLine, wrap y páginas', () => {
        expect(padLine('x'.repeat(60), '1.00')).toBe('x'.repeat(43) + ' 1.00');
        expect(wrap('')).toEqual([]);
        expect(wrap('y'.repeat(48))).toEqual(['y'.repeat(48)]);
        expect([...encode('¿¡ñ', 'CP858')]).toEqual([0xa8, 0xad, 0xa4]);
        expect([...encode('üÜÑ', 'WPC1252')]).toEqual([0xfc, 0xdc, 0xd1]);
    });
});

describe('símbolos º ª °', () => {
    it('se conservan y se codifican en las tres páginas', () => {
        expect(ticketText('Mesa N° 1º y 2ª')).toBe('Mesa N° 1º y 2ª');
        for (const page of ['CP850', 'CP858', 'WPC1252'] as const) expect([...encode('°ºª', page)].includes(0x3f)).toBe(false);
    });
});
