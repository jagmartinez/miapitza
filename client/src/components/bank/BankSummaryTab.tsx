import { FileSpreadsheet, FileText, Lock, Unlock } from 'lucide-react';
import {
    Badge, Button, DataTable, Field, NumberInput, StatCard, TableToolbar, formatMoney, formatPercent, type Column,
} from '@/ui';
import type { Workspace } from './bankReconciliationApi';
import { KIND_LABEL, computeTotals } from './bankMath';
import type { StatementLine } from './bankReconciliationApi';
import styles from './BankReconciliationTabs.module.css';

interface Props {
    symbol: string;
    busy: boolean;
    workspace: Workspace;
    bankTotal: number | null;
    bankBalance: number | null;
    bankOnlyLines: StatementLine[];
    importedTotal: number | null;
    statementImported: boolean;
    onBankTotalChange(v: number | null): void;
    onBankBalanceChange(v: number | null): void;
    onExport(format: 'xlsx' | 'pdf'): void;
    onClose(): void;
    onReopen(): void;
}

type Row = { key: string; label: string; amount: number | null; hint?: string };

export function BankSummaryTab({
    symbol, busy, workspace, bankTotal, bankBalance, bankOnlyLines, importedTotal, statementImported,
    onBankTotalChange, onBankBalanceChange, onExport, onClose, onReopen,
}: Props) {
    const money = (v: unknown) => formatMoney(v, symbol);
    const closed = workspace.closed;
    const s = closed ? closed.details.summary : workspace.summary;
    const effTotal = closed ? closed.details.bankTotal : bankTotal;
    const effBalance = closed ? closed.details.bankBalance : bankBalance;
    const effLines = closed ? closed.details.bankOnlyLines : bankOnlyLines;
    const effImported = closed ? closed.details.statementImported === true : statementImported;
    const t = computeTotals(s, effTotal, effLines, effImported, effBalance);
    const transitForBalance = s.inTransit + s.carriedOverPending + (s.matchedOtherPeriod ?? 0);

    const rows: Row[] = [
        { key: 'bank', label: 'Movimientos según banco', amount: effTotal, hint: effTotal === null ? 'Importa el estado de cuenta o escribe el total' : undefined },
        { key: 'system', label: 'Movimientos bancarizables según sistema', amount: s.systemTotal },
        { key: 'diff', label: 'Diferencia banco − sistema', amount: t.difference },
        { key: 'transit', label: '(−) Partidas en tránsito del período', amount: s.inTransit ? -s.inTransit : 0 },
        { key: 'other', label: '(−) Conciliadas en otro período', amount: s.matchedOtherPeriod ? -s.matchedOtherPeriod : 0 },
        { key: 'prior', label: '(+) Conciliadas de períodos anteriores', amount: s.carriedOverMatched },
        {
            key: 'bankOnly', label: '(+) Partidas solo en banco', amount: effTotal === null && !effImported ? null : t.bankOnly,
            hint: effImported ? `${effLines.length} línea(s) sin conciliar` : 'Sin detallar: importa el estado de cuenta para identificarlas',
        },
        { key: 'matchDiff', label: '(±) Diferencias en emparejamientos (comisiones)', amount: s.matchDifferences },
        { key: 'unexplained', label: 'Diferencia sin explicar', amount: t.unexplained, hint: t.unexplained === null && effTotal !== null ? 'Requiere estado de cuenta importado' : undefined },
        { key: 'balance', label: 'Saldo final según banco', amount: effBalance, hint: effBalance === null ? 'Escribe el saldo final del estado de cuenta' : undefined },
        {
            key: 'adjusted', label: 'Saldo conciliado (banco + en tránsito − solo en banco − comisiones)', amount: t.adjustedBalance,
            hint: t.adjustedBalance === null
                ? (effBalance === null ? 'Falta el saldo final del banco' : 'Requiere estado de cuenta importado para descontar las partidas solo en banco')
                : `Saldo que debería reflejar el sistema al cierre; incluye ${money(transitForBalance)} en tránsito`,
        },
    ];
    const columns: Column<Row>[] = [
        { key: 'label', header: 'Concepto', render: (r) => <span className={styles.cellStack}><span>{r.label}</span>{r.hint && <span className={styles.note}>{r.hint}</span>}</span> },
        { key: 'amount', header: `Monto (${symbol})`, type: 'money', accessor: (r) => r.amount ?? '—' },
    ];
    const kindColumns: Column<Workspace['summary']['byKind'][number]>[] = [
        { key: 'kind', header: 'Origen', accessor: (k) => KIND_LABEL[k.kind] },
        { key: 'system', header: `Sistema (${symbol})`, type: 'money' },
        { key: 'pending', header: `En tránsito (${symbol})`, type: 'money' },
    ];

    const unexplained = t.unexplained ?? null;
    const total = s.matchedCount + s.pendingCount;

    return (
        <>
            <TableToolbar
                actions={(
                    <>
                        <Button icon={FileSpreadsheet} onClick={() => onExport('xlsx')} disabled={busy}>Exportar Excel</Button>
                        <Button icon={FileText} onClick={() => onExport('pdf')} disabled={busy}>Exportar PDF</Button>
                        {closed
                            ? <Button icon={Unlock} onClick={onReopen} disabled={busy}>Reabrir período</Button>
                            : <Button variant="primary" icon={Lock} onClick={onClose} disabled={busy}>Cerrar período</Button>}
                    </>
                )}
            >
                {closed ? (
                    <p className={styles.note} role="status">
                        <Badge tone="success" dot>Cerrado</Badge>{' '}
                        el {new Date(closed.closedAt).toLocaleDateString('es-NI')}{closed.closedBy ? ` por ${closed.closedBy}` : ''}
                        {closed.details.notes ? ` · ${closed.details.notes}` : ''}
                    </p>
                ) : (
                    <>
                        <Field label="Total movimientos según banco" htmlFor="bank-total">
                            <NumberInput id="bank-total" value={bankTotal} onChange={onBankTotalChange} prefix={symbol} />
                        </Field>
                        <Field label="Saldo final del estado de cuenta" htmlFor="bank-balance">
                            <NumberInput id="bank-balance" value={bankBalance} onChange={onBankBalanceChange} prefix={symbol} />
                        </Field>
                        {importedTotal !== null && bankTotal !== importedTotal && (
                            <Button variant="ghost" size="sm" onClick={() => onBankTotalChange(importedTotal)}>Usar total importado ({money(importedTotal)})</Button>
                        )}
                    </>
                )}
            </TableToolbar>

            <div className={styles.kpis}>
                <StatCard
                    label="Diferencia sin explicar"
                    value={unexplained === null ? '—' : money(unexplained)}
                    tone={unexplained === null ? 'neutral' : Math.abs(unexplained) <= workspace.tolerance ? 'success' : 'danger'}
                    context={unexplained === null
                        ? (effTotal === null ? 'Falta el total según banco' : `Banco − sistema ${money(t.difference)}; importa el estado de cuenta para detallarla`)
                        : `Banco − sistema ${money(t.difference)}; explicada ${money(t.explained)}`}
                />
                <StatCard
                    label="Conciliado"
                    value={formatPercent(s.reconciledPercent)}
                    tone={s.reconciledPercent >= 100 ? 'success' : s.reconciledPercent >= 80 ? 'primary' : 'warning'}
                    context={`${s.matchedCount} de ${total} partidas · ${money(s.matchedSystem)} conciliado`}
                />
                <StatCard
                    label="Partidas en tránsito"
                    value={money(s.inTransit)}
                    tone={s.inTransitCount === 0 ? 'success' : 'warning'}
                    context={`${s.inTransitCount} partida(s) del período${s.carriedOverPending ? ` + ${money(s.carriedOverPending)} de períodos anteriores` : ''}`}
                />
                <StatCard
                    label="Saldo conciliado"
                    value={t.adjustedBalance === null ? '—' : money(t.adjustedBalance)}
                    context={effBalance === null
                        ? 'Escribe el saldo final del estado de cuenta'
                        : t.adjustedBalance === null
                            ? `Saldo banco ${money(effBalance)}; importa el estado de cuenta para ajustarlo`
                            : `Saldo banco ${money(effBalance)} + ${money(transitForBalance)} en tránsito − ${money(t.bankOnly)} solo en banco`}
                />
            </div>

            <section className={styles.section} aria-label="Composición de la diferencia">
                <h2 className={styles.sectionTitle}>Composición de la diferencia</h2>
                <DataTable ariaLabel="Composición de la diferencia" columns={columns} rows={rows} rowKey={(r) => r.key} />
            </section>
            <section className={styles.section} aria-label="Movimientos por origen">
                <h2 className={styles.sectionTitle}>Movimientos por origen</h2>
                <DataTable ariaLabel="Movimientos por origen" columns={kindColumns} rows={s.byKind} rowKey={(k) => k.kind} />
            </section>
            {s.matchedElsewhere > 0 && (
                <p className={styles.note}>{money(s.matchedElsewhere)} del período están conciliados contra otra cuenta y no se incluyen.</p>
            )}
        </>
    );
}
