import { Undo2 } from 'lucide-react';
import { Badge, DataTable, IconButton, formatMoney, type Column } from '@/ui';
import type { MatchedGroup } from './bankReconciliationApi';
import styles from './BankReconciliationTabs.module.css';

interface Props {
    symbol: string;
    closed: boolean;
    busy: boolean;
    matched: MatchedGroup[];
    onUndo(group: MatchedGroup): void;
}

export function BankMatchedTab({ symbol, closed, busy, matched, onUndo }: Props) {
    const money = (v: unknown) => formatMoney(v, symbol);
    const columns: Column<MatchedGroup>[] = [
        { key: 'bankDate', header: 'Fecha banco', type: 'date', accessor: (g) => g.bankLine?.date ?? null },
        {
            key: 'reference', header: 'Referencia / voucher',
            render: (g) => (
                <span className={styles.cellStack}>
                    <span>{g.bankLine?.reference || g.voucher || g.bankLine?.description || '—'}</span>
                    {g.note && <span className={styles.note}>{g.note}</span>}
                </span>
            ),
        },
        {
            key: 'items', header: 'Movimientos del sistema',
            render: (g) => (
                <span className={styles.cellStack}>
                    {g.items.slice(0, 3).map((i) => <span key={i.key}>{i.description} · {i.dateKey} · {money(i.amount)}</span>)}
                    {g.items.length > 3 && <span className={styles.note}>+{g.items.length - 3} más</span>}
                </span>
            ),
        },
        { key: 'systemAmount', header: `Sistema (${symbol})`, type: 'money' },
        { key: 'bankAmount', header: `Banco (${symbol})`, type: 'money', hideBelow: 'md' },
        { key: 'difference', header: `Diferencia (${symbol})`, type: 'money', hideBelow: 'md' },
        {
            key: 'mode', header: 'Modo', type: 'status', hideBelow: 'lg',
            render: (g) => <Badge tone={g.mode === 'AUTO' ? 'primary' : 'neutral'}>{g.mode === 'AUTO' ? 'Sugerido' : 'Manual'}</Badge>,
        },
        { key: 'matchedBy', header: 'Usuario', hideBelow: 'lg', accessor: (g) => g.matchedBy ?? '—' },
        {
            key: 'actions', header: 'Acciones', type: 'actions', width: '90px',
            render: (g) => (
                <span className={styles.rowActions}>
                    <IconButton icon={Undo2} size="sm" tooltip="Deshacer" label="Deshacer conciliación" disabled={closed || busy} onClick={() => onUndo(g)} />
                </span>
            ),
        },
    ];
    return (
        <DataTable
            ariaLabel="Partidas conciliadas"
            columns={columns}
            rows={matched}
            rowKey={(g) => g.group}
            empty="Aún no hay partidas conciliadas en este período."
        />
    );
}
