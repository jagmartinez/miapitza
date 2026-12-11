import type { CodePage } from './codepages';

/** 80 mm thermal paper, monospaced font: 48 columns. Double-size text (GS ! 0x11) fits half of that. */
export const TICKET_WIDTH = 48;
export const DOUBLE_WIDTH = 24;

/**
 * Character policy. The printer prints a Latin code page (CP850/858/1252), so the ticket keeps printable ASCII plus the
 * Spanish letters ñ Ñ á é í ó ú Á É Í Ó Ú, ¿ ¡ and the middle dot of the footer (all in those pages). "€" is kept only
 * when the page has it (CP858, WPC1252). Everything else is transliterated: typographic quotes and dashes to their ASCII
 * form, other accented letters to the base letter (ü -> u, ç -> c), control characters (tab, newline) to a space;
 * anything left (emoji, symbols) becomes "?". It works by code point, so one emoji is one column.
 */
const KEEP = new Set([...'ñÑáéíóúÁÉÍÓÚ·¿¡ºª°']);
const MAP: Record<string, string> = { '“': '"', '”': '"', '„': '"', '‘': "'", '’': "'", '–': '-', '—': '-', '−': '-', '…': '.', '×': 'x', '€': 'E' };

export function ticketText(input: string, codePage?: CodePage): string {
    const euro = codePage === 'CP858' || codePage === 'WPC1252';
    let out = '';
    // Composed form first, so a decomposed "e + accent" survives as one allowed letter.
    for (const ch of String(input ?? '').normalize('NFC')) {
        if (KEEP.has(ch) || (ch >= ' ' && ch <= '~') || (euro && ch === '€')) out += ch;
        else if (MAP[ch]) out += MAP[ch];
        else if (/\s/.test(ch) || ch < ' ' || ch === '\u007f') out += ' ';
        else {
            const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
            out += base.length === 1 && base >= ' ' && base <= '~' ? base : '?';
        }
    }
    return out;
}

/**
 * Money on paper: comma thousands, dot decimals, always two decimals ("1,234,567.50", "-1,234.50", "0.00").
 * Hand-rolled on purpose: the tablet's locale must never change a printed amount. Anything not a finite number is 0.00.
 */
export function formatAmount(value: unknown): string {
    const n = Number(value);
    const v = Number.isFinite(n) ? n : 0;
    const cents = Math.round(Math.abs(v) * 100);
    const whole = String(Math.floor(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return `${v < 0 && cents > 0 ? '-' : ''}${whole}.${String(cents % 100).padStart(2, '0')}`;
}

/** Left text and right text on one row, padded with spaces; the left is cut (never the right) so the row fits. */
export function padLine(left: string, right: string, width = TICKET_WIDTH): string {
    const r = right.slice(0, width);
    const l = left.slice(0, Math.max(0, width - r.length - (r && left ? 1 : 0)));
    return l + ' '.repeat(Math.max(0, width - l.length - r.length)) + r;
}

/** Label and flush-right value without ever cutting the label: a long label wraps and the value sits on its last line. */
export function labelValue(label: string, value: string, width = TICKET_WIDTH): string[] {
    const lines = wrap(label, Math.max(1, width - value.length - 1));
    if (lines.length === 1 && label.length + 1 + value.length <= width) return [padLine(label, value, width)];
    const all = wrap(label, width);
    const last = all.pop() ?? '';
    return last.length + 1 + value.length <= width ? [...all, padLine(last, value, width)] : [...all, last, padLine('', value, width)];
}

/** Word wrap to the width (no trailing spaces); a word longer than a line is cut into pieces. */
export function wrap(text: string, width = TICKET_WIDTH): string[] {
    const lines: string[] = [];
    let line = '';
    for (const raw of text.split(/\s+/).filter(Boolean)) {
        let word = raw;
        while (word.length > width) {
            if (line) {
                lines.push(line);
                line = '';
            }
            lines.push(word.slice(0, width));
            word = word.slice(width);
        }
        if (line && line.length + 1 + word.length > width) {
            lines.push(line);
            line = word;
        } else line = line ? `${line} ${word}` : word;
    }
    if (line) lines.push(line);
    return lines;
}
