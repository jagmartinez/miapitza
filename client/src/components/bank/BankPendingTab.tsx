import { useMemo, useRef, useState } from 'react';
import { CheckCircle2, FileUp, Link2, Settings2, Sparkles } from 'lucide-react';
import {
    AppSelect, Badge, Button, Checkbox, DataTable, DateInput, Field, FormGrid, FullScreenModal, Input, NumberInput, TableToolbar, Textarea,
    formatMoney, type Column,
} from '@/ui';
import type { MatchPayload, PaymentScopeInfo, PendingItem, StatementLine, Suggestion } from './bankReconciliationApi';
import { KIND_LABEL, closestLine, manualBankEvidence, sumMoney } from './bankMath';
import styles from './BankReconciliationTabs.module.css';

interface Props {
    symbol: string;
    closed: boolean;
    busy: boolean;
    pending: PendingItem[];
    /** Líneas importadas aún sin conciliar. */
    lines: StatementLine[];
    /** Hay un estado de cuenta importado (aunque `lines` esté vacío porque todo se concilió). */
    statementImported: boolean;
    suggestions: Suggestion[];
    dateWindowDays: number;
    tolerance: number;
    paymentScope?: PaymentScopeInfo;
    onConfigurePayments?(): void;
    onDateWindowChange(days: number): void;
    onImport(file: File): void;
    onClearLines(): void;
    onSuggest(): void;
    onMatch(matches: MatchPayload[]): Promise<boolean>;
}

const ref = (i: { source: PendingItem['source']; id: number }) => ({ source: i.source, id: i.id });

export function BankPendingTab({
    symbol, closed, busy, pending, lines, statementImported, suggestions, dateWindowDays, tolerance, paymentScope, onConfigurePayments,
    onDateWindowChange, onImport, onClearLines, onSuggest, onMatch,
}: Props) {
    const money = (v: unknown) => formatMoney(v, symbol);
    const fileRef = useRef<HTMLInputElement>(null);
    const [selectedItems, setSelectedItems] = useState<string[]>([]);
    const [selectedLine, setSelectedLine] = useState<string | null>(null);
    const [acceptedSuggestions, setAcceptedSuggestions] = useState<string[] | null>(null);
    const [manualOpen, setManualOpen] = useState(false);
    const [voucher, setVoucher] = useState('');
    const [voucherDate, setVoucherDate] = useState('');
    const [voucherAmount, setVoucherAmount] = useState<number | null>(null);
    const [modalLineId, setModalLineId] = useState<string | null>(null);
    const [note, setNote] = useState('');

    const itemsByKey = useMemo(() => new Map(pending.map((i) => [i.key, i])), [pending]);
    const linesById = useMemo(() => new Map(lines.map((l) => [l.id, l])), [lines]);
    // Sugerencias aún vigentes (sus partidas y línea siguen pendientes).
    const liveSuggestions = suggestions.filter((s) => linesById.has(s.lineId) && s.itemKeys.every((k) => itemsByKey.has(k)));
    const accepted = acceptedSuggestions ?? liveSuggestions.map((s) => s.lineId);

    const chosen = selectedItems.map((k) => itemsByKey.get(k)).filter(Boolean) as PendingItem[];
    const chosenTotal = sumMoney(chosen.map((i) => i.amount));
    const tableLine = selectedLine ? linesById.get(selectedLine) ?? null : null;
    // Con estado de cuenta importado la conciliación manual va contra una de sus líneas.
    const line = tableLine ?? (modalLineId ? linesById.get(modalLineId) ?? null : null);
    const evidence = manualBankEvidence(lines, line?.id ?? null, { reference: voucher, date: voucherDate, amount: voucherAmount }, statementImported);
    const bankAmount = line ? line.amount : voucherAmount ?? chosenTotal;
    const diff = Math.round((bankAmount - chosenTotal) * 100) / 100;
    const needsNote = Math.abs(diff) > tolerance;

    const toggleItem = (key: string) => setSelectedItems((cur) => cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]);

    const openManual = () => {
        setVoucher('');
        setVoucherDate(chosen[0]?.dateKey ?? '');
        setVoucherAmount(null);
        setModalLineId(tableLine ? null : closestLine(lines, chosenTotal)?.id ?? null);
        setNote('');
        setManualOpen(true);
    };

    const submitManual = async (e: React.FormEvent) => {
        e.preventDefault();
        if (evidence.error) return;
        const ok = await onMatch([{ items: chosen.map(ref), bankLine: evidence.bankLine, voucher: evidence.voucher, note: note.trim() || null, mode: 'MANUAL' }]);
        if (ok) {
            setManualOpen(false);
            setSelectedItems([]);
            setSelectedLine(null);
        }
    };

    const applySuggestions = async () => {
        const picked = liveSuggestions.filter((s) => accepted.includes(s.lineId));
        if (picked.length === 0) return;
        const ok = await onMatch(picked.map((s) => {
            const l = linesById.get(s.lineId)!;
            return {
                items: s.itemKeys.map((k) => ref(itemsByKey.get(k)!)),
                bankLine: { date: l.date, amount: l.amount, reference: l.reference, description: l.description },
                note: Math.abs(s.bankAmount - s.systemAmount) > tolerance ? 'Diferencia aceptada desde sugerencia' : null,
                mode: 'AUTO',
            };
        }));
        if (ok) setAcceptedSuggestions(null);
    };

    const pendingColumns: Column<PendingItem>[] = [
        {
            key: 'select', header: '', width: '3rem',
            render: (i) => (
                <Checkbox aria-label={`Seleccionar ${i.description}`} checked={selectedItems.includes(i.key)} onChange={() => toggleItem(i.key)} disabled={closed} label="" />
            ),
        },
        { key: 'dateKey', header: 'Fecha', type: 'date', accessor: (i) => i.date },
        { key: 'kind', header: 'Origen', render: (i) => <Badge tone={i.kind === 'DEPOSIT' ? 'primary' : 'neutral'}>{KIND_LABEL[i.kind]}</Badge> },
        {
            key: 'description', header: 'Descripción',
            render: (i) => (
                <span className={styles.cellStack}>
                    <span>{i.description}</span>
                    {i.carriedOver && <Badge tone="warning">Período anterior</Badge>}
                </span>
            ),
        },
        { key: 'method', header: 'Método', hideBelow: 'lg' },
        { key: 'reference', header: 'Referencia', hideBelow: 'md', accessor: (i) => i.reference ?? '—' },
        { key: 'amount', header: `Monto (${symbol})`, type: 'money' },
    ];

    const lineColumns: Column<StatementLine>[] = [
        {
            key: 'select', header: '', width: '3rem',
            render: (l) => (
                <Checkbox
                    aria-label={`Elegir línea ${l.id}`}
                    checked={selectedLine === l.id}
                    onChange={() => setSelectedLine((cur) => cur === l.id ? null : l.id)}
                    disabled={closed}
                    label=""
                />
            ),
        },
        { key: 'date', header: 'Fecha', type: 'date' },
        { key: 'reference', header: 'Referencia', accessor: (l) => l.reference ?? '—' },
        { key: 'description', header: 'Descripción', hideBelow: 'md' },
        { key: 'amount', header: `Monto (${symbol})`, type: 'money' },
    ];

    const suggestionColumns: Column<Suggestion>[] = [
        {
            key: 'select', header: '', width: '3rem',
            render: (s) => (
                <Checkbox
                    aria-label={`Aceptar sugerencia ${s.lineId}`}
                    checked={accepted.includes(s.lineId)}
                    onChange={() => setAcceptedSuggestions(accepted.includes(s.lineId) ? accepted.filter((id) => id !== s.lineId) : [...accepted, s.lineId])}
                    label=""
                />
            ),
        },
        {
            key: 'line', header: 'Línea del banco',
            render: (s) => {
                const l = linesById.get(s.lineId)!;
                return <span className={styles.cellStack}><span>{l.date} · {l.reference || l.description || 'Sin referencia'}</span></span>;
            },
        },
        {
            key: 'items', header: 'Movimientos del sistema',
            render: (s) => <span className={styles.cellStack}>{s.itemKeys.map((k) => <span key={k}>{itemsByKey.get(k)?.description} · {itemsByKey.get(k)?.dateKey}</span>)}</span>,
        },
        { key: 'reasons', header: 'Criterio', hideBelow: 'lg', accessor: (s) => s.reasons.join(' · ') },
        { key: 'bankAmount', header: `Monto (${symbol})`, type: 'money' },
    ];

    return (
        <>
            {paymentScope && paymentScope.unassigned.length > 0 && (
                <div className={styles.warning} role="note">
                    <p className={styles.warningText}>
                        Los cobros con {paymentScope.unassigned.map((m) => m.name).join(', ')} no tienen cuenta bancaria asignada y aparecen
                        como pendientes en todas las cuentas. Asígnalos para que no inflen las partidas en tránsito de otras cuentas.
                    </p>
                    {onConfigurePayments
                        ? <Button size="sm" icon={Settings2} onClick={onConfigurePayments} disabled={busy}>Asignar métodos de cobro</Button>
                        : <span className={styles.note}>Pide a un administrador de la empresa que los asigne.</span>}
                </div>
            )}

            <TableToolbar
                actions={(
                    <>
                        <input
                            ref={fileRef}
                            type="file"
                            accept=".csv,.txt,.xlsx"
                            hidden
                            aria-label="Archivo del estado de cuenta"
                            onChange={(e) => { const f = e.target.files?.[0]; if (f) onImport(f); e.target.value = ''; }}
                        />
                        <Button icon={FileUp} onClick={() => fileRef.current?.click()} disabled={closed || busy}>Importar estado de cuenta</Button>
                        <Button icon={Sparkles} onClick={onSuggest} disabled={closed || busy || lines.length === 0 || pending.length === 0}>Sugerir emparejamientos</Button>
                        <Button variant="primary" icon={Link2} onClick={openManual} disabled={closed || busy || chosen.length === 0}>
                            Conciliar selección{chosen.length ? ` (${chosen.length})` : ''}
                        </Button>
                    </>
                )}
            >
                <Field label="Tolerancia de fecha (± días)" htmlFor="bank-window">
                    <NumberInput id="bank-window" value={dateWindowDays} onChange={(v) => onDateWindowChange(Math.max(0, Math.min(15, Math.trunc(v ?? 0))))} min={0} decimals={0} />
                </Field>
                {chosen.length > 0 && (
                    <p className={styles.note} role="status">
                        {chosen.length} movimiento(s) seleccionados por {money(chosenTotal)}
                        {line ? ` · línea del banco ${money(line.amount)}` : ''}
                    </p>
                )}
            </TableToolbar>

            {liveSuggestions.length > 0 && (
                <section className={styles.section} aria-label="Emparejamientos sugeridos">
                    <div className={styles.sectionHead}>
                        <h2 className={styles.sectionTitle}>Emparejamientos sugeridos</h2>
                        <Button variant="primary" size="sm" icon={CheckCircle2} onClick={() => void applySuggestions()} disabled={busy || closed || accepted.length === 0}>
                            Aplicar {accepted.filter((id) => liveSuggestions.some((s) => s.lineId === id)).length} sugerencia(s)
                        </Button>
                    </div>
                    <DataTable ariaLabel="Emparejamientos sugeridos" columns={suggestionColumns} rows={liveSuggestions} rowKey={(s) => s.lineId} />
                </section>
            )}

            <section className={styles.section} aria-label="Movimientos del sistema pendientes">
                <h2 className={styles.sectionTitle}>Movimientos del sistema sin conciliar</h2>
                <DataTable
                    ariaLabel="Movimientos del sistema pendientes"
                    columns={pendingColumns}
                    rows={pending}
                    rowKey={(i) => i.key}
                    empty="No hay cobros con tarjeta, transferencias ni depósitos pendientes en el período."
                />
            </section>

            <section className={styles.section} aria-label="Líneas del estado de cuenta">
                <div className={styles.sectionHead}>
                    <h2 className={styles.sectionTitle}>Líneas del estado de cuenta sin conciliar</h2>
                    {lines.length > 0 && <Button variant="ghost" size="sm" onClick={onClearLines} disabled={busy}>Descartar importación</Button>}
                </div>
                <DataTable
                    ariaLabel="Líneas del estado de cuenta sin conciliar"
                    columns={lineColumns}
                    rows={lines}
                    rowKey={(l) => l.id}
                    empty="Importa el estado de cuenta (CSV o Excel con columnas Fecha y Monto o Débito/Crédito) o concilia con la referencia del voucher."
                />
            </section>

            <FullScreenModal
                isOpen={manualOpen}
                size="compact"
                onClose={() => setManualOpen(false)}
                title="Conciliar movimientos"
                subtitle={`${chosen.length} movimiento(s) por ${money(chosenTotal)}`}
                dirty={Boolean(voucher || note)}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose}>Cancelar</Button>
                        <Button
                            variant="primary" type="submit" form="bank-manual-match" loading={busy}
                            disabled={busy || evidence.error !== null || (needsNote && !note.trim())}
                        >
                            Conciliar
                        </Button>
                    </>
                )}
            >
                <form id="bank-manual-match" onSubmit={(e) => void submitManual(e)} className={styles.stack}>
                    {tableLine ? (
                        <p className={styles.note}>
                            Contra la línea del banco del {tableLine.date}: {tableLine.reference || tableLine.description || 'sin referencia'} por {money(tableLine.amount)}.
                        </p>
                    ) : lines.length > 0 ? (
                        <Field
                            label="Línea del estado de cuenta"
                            htmlFor="bank-match-line"
                            required
                            hint="Hay un estado de cuenta importado: elige su línea para que no quede como partida solo en banco."
                        >
                            <AppSelect<string>
                                inputId="bank-match-line"
                                options={lines.map((l) => ({ value: l.id, label: `${l.date} · ${l.reference || l.description || 'Sin referencia'} · ${money(l.amount)}` }))}
                                value={modalLineId}
                                onChange={setModalLineId}
                                placeholder="Selecciona la línea del banco"
                            />
                        </Field>
                    ) : statementImported ? (
                        <p className={styles.note} role="alert">{evidence.error}</p>
                    ) : (
                        <FormGrid>
                            <Field label="Referencia / voucher bancario" htmlFor="bank-voucher" required>
                                <Input id="bank-voucher" value={voucher} onChange={(e) => setVoucher(e.target.value)} placeholder="Número de voucher, lote o transferencia" autoFocus />
                            </Field>
                            <Field label="Fecha en el banco" htmlFor="bank-voucher-date">
                                <DateInput id="bank-voucher-date" value={voucherDate} onChange={(e) => setVoucherDate(e.target.value)} />
                            </Field>
                            <Field label="Monto acreditado (si difiere)" htmlFor="bank-voucher-amount">
                                <NumberInput id="bank-voucher-amount" value={voucherAmount} onChange={setVoucherAmount} prefix={symbol} />
                            </Field>
                        </FormGrid>
                    )}
                    <p className={styles.note} role="status">
                        Diferencia banco − sistema: <strong>{money(diff)}</strong>
                        {needsNote ? ' · explica la diferencia (p. ej. comisión del adquirente).' : ''}
                    </p>
                    <Field label="Nota" htmlFor="bank-match-note" required={needsNote}>
                        <Textarea id="bank-match-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
                    </Field>
                </form>
            </FullScreenModal>
        </>
    );
}
