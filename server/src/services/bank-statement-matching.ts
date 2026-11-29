/**
 * Lógica pura de conciliación bancaria (sin Prisma): lectura de estados de
 * cuenta (CSV / filas de Excel) y emparejamiento sugerido por
 * monto + fecha ± n días + referencia. Todo importe se compara en centavos.
 */

export type SystemSource = 'POS' | 'CAT' | 'DEP';

export interface SystemItem {
    /** `${source}:${id}` */
    key: string;
    source: SystemSource;
    id: number;
    /** Fecha calendario en la zona de la empresa (YYYY-MM-DD). */
    dateKey: string;
    amount: number;
    reference: string | null;
    kind: 'CARD' | 'BANK_TRANSFER' | 'DEPOSIT';
    description: string;
}

export interface StatementLine {
    id: string;
    /** YYYY-MM-DD */
    date: string;
    amount: number;
    reference: string | null;
    description: string;
}

export interface MatchSuggestion {
    lineId: string;
    itemKeys: string[];
    score: number;
    reasons: string[];
    systemAmount: number;
    bankAmount: number;
}

export interface SuggestOptions {
    dateWindowDays?: number;
    toleranceCents?: number;
}

export const toCents = (value: number) => Math.round(Number(value) * 100);

export function normalizeReference(value: string | null | undefined): string {
    if (!value) return '';
    return String(value)
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .replace(/^0+(?=\d)/, '');
}

/** Coincidencia de referencia: igual, o una contiene a la otra con ≥ 4 caracteres. */
export function referencesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
    const x = normalizeReference(a);
    const y = normalizeReference(b);
    if (!x || !y) return false;
    if (x === y) return true;
    const [short, long] = x.length <= y.length ? [x, y] : [y, x];
    return short.length >= 4 && long.includes(short);
}

function dayNumber(dateKey: string): number {
    const [y, m, d] = dateKey.split('-').map(Number);
    return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function dayDiff(a: string, b: string): number {
    return Math.abs(dayNumber(a) - dayNumber(b));
}

/**
 * Sugerencias de emparejamiento.
 * 1) Uno a uno: mismo monto (± tolerancia), fecha dentro de la ventana; la
 *    referencia suma puntaje y desempata. Asignación voraz por puntaje.
 * 2) Lote de tarjetas: si una línea no tuvo pareja, se prueba la suma de los
 *    cobros con tarjeta pendientes de un mismo día dentro de la ventana
 *    (liquidación diaria del adquirente).
 */
export function suggestMatches(items: SystemItem[], lines: StatementLine[], options: SuggestOptions = {}): MatchSuggestion[] {
    const window = Math.max(0, Math.min(15, Math.trunc(options.dateWindowDays ?? 3)));
    const tolerance = Math.max(0, Math.trunc(options.toleranceCents ?? 0));
    const candidates: Array<{ line: StatementLine; item: SystemItem; score: number; reasons: string[] }> = [];

    for (const line of lines) {
        const lineCents = toCents(line.amount);
        if (lineCents <= 0) continue;
        for (const item of items) {
            const diffCents = Math.abs(toCents(item.amount) - lineCents);
            if (diffCents > tolerance) continue;
            const days = dayDiff(item.dateKey, line.date);
            if (days > window) continue;
            const refHit = referencesMatch(item.reference, line.reference) || referencesMatch(item.reference, line.description);
            const reasons = [diffCents === 0 ? 'Mismo monto' : 'Monto dentro de tolerancia'];
            reasons.push(days === 0 ? 'Misma fecha' : `Fecha ±${days} día(s)`);
            if (refHit) reasons.push('Referencia coincide');
            const score = 50 + (diffCents === 0 ? 10 : 0) + (refHit ? 40 : 0) - days * 5;
            candidates.push({ line, item, score, reasons });
        }
    }

    candidates.sort((a, b) => b.score - a.score || a.line.id.localeCompare(b.line.id) || a.item.key.localeCompare(b.item.key));
    const usedLines = new Set<string>();
    const usedItems = new Set<string>();
    const out: MatchSuggestion[] = [];
    for (const c of candidates) {
        if (usedLines.has(c.line.id) || usedItems.has(c.item.key)) continue;
        usedLines.add(c.line.id);
        usedItems.add(c.item.key);
        out.push({ lineId: c.line.id, itemKeys: [c.item.key], score: c.score, reasons: c.reasons, systemAmount: c.item.amount, bankAmount: c.line.amount });
    }

    // Lotes diarios de tarjeta.
    const cardByDay = new Map<string, SystemItem[]>();
    for (const item of items) {
        if (item.kind !== 'CARD' || usedItems.has(item.key)) continue;
        const list = cardByDay.get(item.dateKey) ?? [];
        list.push(item);
        cardByDay.set(item.dateKey, list);
    }
    for (const line of lines) {
        if (usedLines.has(line.id) || toCents(line.amount) <= 0) continue;
        const lineCents = toCents(line.amount);
        let best: { day: string; group: SystemItem[]; days: number } | null = null;
        for (const [day, group] of cardByDay) {
            if (group.length < 2 || group.some((i) => usedItems.has(i.key))) continue;
            const days = dayDiff(day, line.date);
            if (days > window) continue;
            const sum = group.reduce((s, i) => s + toCents(i.amount), 0);
            if (Math.abs(sum - lineCents) > tolerance) continue;
            if (!best || days < best.days) best = { day, group, days };
        }
        if (!best) continue;
        usedLines.add(line.id);
        best.group.forEach((i) => usedItems.add(i.key));
        out.push({
            lineId: line.id,
            itemKeys: best.group.map((i) => i.key),
            score: 40 - best.days * 5,
            reasons: [`Lote de ${best.group.length} cobros con tarjeta del ${best.day}`, best.days === 0 ? 'Misma fecha' : `Fecha ±${best.days} día(s)`],
            systemAmount: best.group.reduce((s, i) => s + toCents(i.amount), 0) / 100,
            bankAmount: line.amount,
        });
    }
    return out.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------- parsing

const stripAccents = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
/** Encabezado normalizado: sin acentos, sin sufijos entre paréntesis/corchetes ("Monto (C$)") ni signos. */
const headerKey = (v: unknown) => stripAccents(String(v ?? '')).toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, '').replace(/[^a-z]/g, '');

const HEADER_SYNONYMS: Record<'date' | 'description' | 'reference' | 'amount' | 'debit' | 'credit', string[]> = {
    date: ['fecha', 'date', 'fechaoperacion', 'fechavalor', 'fechatransaccion', 'fechacontable'],
    description: ['descripcion', 'concepto', 'detalle', 'description', 'transaccion', 'glosa'],
    reference: ['referencia', 'ref', 'documento', 'nodocumento', 'numdocumento', 'reference', 'boleta', 'voucher', 'comprobante', 'numero', 'no'],
    amount: ['monto', 'importe', 'amount', 'valor'],
    debit: ['debito', 'debitos', 'cargo', 'cargos', 'retiro', 'retiros', 'debit'],
    credit: ['credito', 'creditos', 'abono', 'abonos', 'deposito', 'depositos', 'credit'],
};

export function parseStatementAmount(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    let s = String(raw).trim();
    if (!s) return null;
    let negative = false;
    if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
    if (s.endsWith('-')) { negative = true; s = s.slice(0, -1); }
    s = s.replace(/[^\d.,-]/g, '');
    if (s.startsWith('-')) { negative = !negative; s = s.slice(1); }
    if (!s || !/\d/.test(s)) return null;
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
        const decimal = lastDot > lastComma ? '.' : ',';
        const thousands = decimal === '.' ? ',' : '.';
        s = s.split(thousands).join('').replace(decimal, '.');
    } else if (lastComma >= 0) {
        s = /,\d{1,2}$/.test(s) && s.split(',').length === 2 ? s.replace(',', '.') : s.split(',').join('');
    } else if (lastDot >= 0 && s.split('.').length > 2) {
        s = s.split('.').join('');
    }
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    return negative ? -n : n;
}

const pad = (n: number) => String(n).padStart(2, '0');

function validDate(y: number, m: number, d: number): string | null {
    if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCMonth() !== m - 1) return null;
    return `${y}-${pad(m)}-${pad(d)}`;
}

/** Fecha de estado de cuenta → YYYY-MM-DD (día/mes/año por defecto, como en la región). */
export function parseStatementDate(raw: unknown): string | null {
    if (raw === null || raw === undefined || raw === '') return null;
    if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) return null;
        return validDate(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate());
    }
    if (typeof raw === 'number') {
        // Serial de Excel (1900).
        if (raw < 20000 || raw > 80000) return null;
        const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(raw) * 86_400_000);
        return validDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    }
    const s = String(raw).trim();
    let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
    if (m) return validDate(Number(m[1]), Number(m[2]), Number(m[3]));
    m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(s);
    if (m) {
        let y = Number(m[3]);
        if (y < 100) y += 2000;
        return validDate(y, Number(m[2]), Number(m[1]));
    }
    return null;
}

type HeaderField = keyof typeof HEADER_SYNONYMS;
/**
 * Orden de prueba por prefijo: débito/crédito antes que monto, para que
 * "Monto débito" o "Crédito (C$)" no se lean como la columna de monto.
 */
const PREFIX_ORDER: HeaderField[] = ['date', 'debit', 'credit', 'amount', 'description', 'reference'];
/** Sinónimos cortos o ambiguos ("no" → "Notas", "valor" → "Valor cuota") sólo por coincidencia exacta. */
const PREFIX_MIN_LENGTH = 5;
const PREFIX_EXCLUDED = new Set(['numero', 'valor']);

function headerFieldOf(key: string, exact: boolean): HeaderField | null {
    if (exact) {
        for (const [field, synonyms] of Object.entries(HEADER_SYNONYMS) as Array<[HeaderField, string[]]>) {
            if (synonyms.includes(key)) return field;
        }
        return null;
    }
    const prefixable = (syn: string) => syn.length >= PREFIX_MIN_LENGTH && !PREFIX_EXCLUDED.has(syn);
    // "Monto débito" / "Importe crédito": columna de monto calificada como débito o crédito.
    const amountPrefix = HEADER_SYNONYMS.amount.find((syn) => key.startsWith(syn));
    for (const field of PREFIX_ORDER) {
        const synonyms = HEADER_SYNONYMS[field].filter(prefixable);
        if (synonyms.some((syn) => key.startsWith(syn))) return field;
        if ((field === 'debit' || field === 'credit') && amountPrefix && synonyms.some((syn) => key.slice(amountPrefix.length).startsWith(syn))) return field;
    }
    return null;
}

/** Columnas reconocidas en una fila: primero coincidencias exactas, luego por prefijo ("Fecha de operación"). */
function detectHeaderColumns(row: unknown[]): Partial<Record<HeaderField, number>> {
    const found: Partial<Record<HeaderField, number>> = {};
    const keys = row.map((cell) => headerKey(cellText(cell)));
    const taken = new Set<number>();
    for (const exact of [true, false]) {
        keys.forEach((key, c) => {
            if (!key || taken.has(c)) return;
            const field = headerFieldOf(key, exact);
            if (field && found[field] === undefined) { found[field] = c; taken.add(c); }
        });
    }
    return found;
}

const isHeaderRow = (found: Partial<Record<HeaderField, number>>) =>
    found.date !== undefined && (found.amount !== undefined || found.credit !== undefined || found.debit !== undefined);

export interface ParsedStatement {
    lines: StatementLine[];
    skipped: number;
    columns: Partial<Record<keyof typeof HEADER_SYNONYMS, number>>;
}

function cellText(v: unknown): string {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'object') {
        const o = v as { text?: unknown; result?: unknown; richText?: Array<{ text: string }> };
        if (o.richText) return o.richText.map((r) => r.text).join('');
        if (o.text !== undefined) return String(o.text);
        if (o.result !== undefined) return String(o.result);
    }
    return String(v).trim();
}

function cellValue(v: unknown): unknown {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
        const o = v as { result?: unknown; text?: unknown };
        if (o.result !== undefined) return o.result;
        if (o.text !== undefined) return o.text;
    }
    return v;
}

/** Convierte filas (CSV o Excel) en líneas de estado de cuenta detectando encabezados. */
export function rowsToStatementLines(rows: unknown[][], maxLines = 2000): ParsedStatement {
    let headerIndex = -1;
    let columns: ParsedStatement['columns'] = {};
    for (let r = 0; r < Math.min(rows.length, 20); r++) {
        const found = detectHeaderColumns(rows[r] || []);
        if (isHeaderRow(found)) {
            headerIndex = r;
            columns = found;
            break;
        }
    }
    if (headerIndex < 0) {
        throw new Error('No se reconocieron los encabezados del estado de cuenta. Se requieren columnas Fecha y Monto (o Débito/Crédito).');
    }

    const lines: StatementLine[] = [];
    let skipped = 0;
    for (let r = headerIndex + 1; r < rows.length; r++) {
        const row = rows[r] || [];
        if (row.every((c) => cellText(c) === '')) continue;
        const date = parseStatementDate(cellValue(row[columns.date!]));
        let amount: number | null = null;
        if (columns.credit !== undefined || columns.debit !== undefined) {
            const credit = columns.credit !== undefined ? parseStatementAmount(cellValue(row[columns.credit])) : null;
            const debit = columns.debit !== undefined ? parseStatementAmount(cellValue(row[columns.debit])) : null;
            if (credit !== null || debit !== null) amount = Math.abs(credit ?? 0) - Math.abs(debit ?? 0);
        }
        if (amount === null && columns.amount !== undefined) amount = parseStatementAmount(cellValue(row[columns.amount]));
        if (!date || amount === null || toCents(amount) === 0) { skipped++; continue; }
        if (lines.length >= maxLines) throw new Error(`El estado de cuenta supera el máximo de ${maxLines} líneas`);
        const reference = columns.reference !== undefined ? cellText(row[columns.reference]) || null : null;
        const description = columns.description !== undefined ? cellText(row[columns.description]) : '';
        lines.push({ id: `L${lines.length + 1}`, date, amount: toCents(amount) / 100, reference, description: description.slice(0, 200) });
    }
    return { lines, skipped, columns };
}

const CSV_DELIMITERS = [';', '\t', '|', ','] as const;

/** Lee CSV con un delimitador dado, respetando comillas dobles. */
function tokenizeCsv(clean: string, delimiter: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];
        if (quoted) {
            if (ch === '"') {
                if (clean[i + 1] === '"') { field += '"'; i++; } else quoted = false;
            } else field += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === delimiter) { row.push(field.trim()); field = ''; }
        else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && clean[i + 1] === '\n') i++;
            row.push(field.trim()); rows.push(row); row = []; field = '';
        } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field.trim()); rows.push(row); }
    return rows;
}

/**
 * Puntaje de un delimitador: debe reconocer la fila de encabezados (fecha + monto
 * o débito/crédito); gana el que deja las filas de datos con el mismo número de
 * columnas que el encabezado (las comas sueltas de una descripción no cuentan) y,
 * a igualdad, el de más columnas.
 */
function delimiterScore(rows: string[][]): number {
    const sample = rows.filter((r) => r.some((c) => c !== '')).slice(0, 40);
    const headerAt = sample.slice(0, 20).findIndex((r) => isHeaderRow(detectHeaderColumns(r)));
    if (headerAt < 0) return Math.max(0, ...sample.map((r) => r.length)) > 1 ? 1 : 0;
    const width = sample[headerAt].length;
    const body = sample.slice(headerAt + 1);
    const consistency = body.length ? body.filter((r) => r.length === width).length / body.length : 1;
    return 10_000 + Math.round(consistency * 1000) + Math.min(width, 99);
}

/** CSV con delimitador autodetectado (; tab | ,) y comillas dobles. */
export function parseCsv(text: string): string[][] {
    const clean = text.replace(/^\uFEFF/, '');
    let best: { rows: string[][]; score: number } | null = null;
    for (const d of CSV_DELIMITERS) {
        const rows = tokenizeCsv(clean, d);
        const score = delimiterScore(rows);
        if (!best || score > best.score) best = { rows, score };
    }
    return best!.rows;
}
