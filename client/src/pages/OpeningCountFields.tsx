import { CASH_DENOMINATIONS } from '../utils/cashDenominations';
import { openingCountTotal, type DenominationCounts } from '../utils/openingCount';
import { Input, formatNumber } from '@/ui';
import styles from './OpeningCountFields.module.css';

interface Props {
    symbol: string;
    bills: DenominationCounts;
    coins: DenominationCounts;
    onBillsChange: (next: DenominationCounts) => void;
    onCoinsChange: (next: DenominationCounts) => void;
    formatMoney: (value: number) => string;
}

const MAX_COUNT = 9999;

const denLabel = (den: number) => formatNumber(den, den % 1 === 0 ? 0 : 2);

/** Conteo obligatorio del fondo inicial: billetes y monedas de córdobas, con total en vivo. */
export function OpeningCountFields({ symbol, bills, coins, onBillsChange, onCoinsChange, formatMoney }: Props) {
    const total = openingCountTotal(bills, coins);

    const rows = (kind: 'bill' | 'coin', dens: readonly number[], counts: DenominationCounts, set: (n: DenominationCounts) => void) =>
        dens.map((den) => (
            <div key={`${kind}-${den}`} role="row" className={styles.row}>
                <span role="cell" className={styles.value}>{symbol} {denLabel(den)}</span>
                <span role="cell" className={styles.input}>
                    <Input
                        type="number"
                        min={0}
                        max={MAX_COUNT}
                        inputMode="numeric"
                        aria-label={`Cantidad de ${kind === 'bill' ? 'billetes' : 'monedas'} de ${symbol} ${denLabel(den)}`}
                        value={counts[den] || ''}
                        onChange={(e) => set({ ...counts, [den]: Math.min(MAX_COUNT, Math.max(0, parseInt(e.target.value, 10) || 0)) })}
                        placeholder="0"
                    />
                </span>
                <span role="cell" className={`${styles.subtotal} ${counts[den] > 0 ? styles.hasValue : ''}`}>
                    {formatMoney(den * (counts[den] || 0))}
                </span>
            </div>
        ));

    const header = (
        <div role="row" className={`${styles.row} ${styles.head}`}>
            <span role="columnheader">Denominación</span>
            <span role="columnheader" className={styles.end}>Cantidad</span>
            <span role="columnheader" className={styles.end}>Subtotal</span>
        </div>
    );

    return (
        <div role="table" aria-label="Billetaje de apertura" className={styles.table}>
            <div className={styles.cols}>
                <div role="rowgroup" aria-label="Billetes" className={styles.col}>
                    {header}
                    <div role="row" className={styles.group}><span role="cell">Billetes</span></div>
                    {rows('bill', CASH_DENOMINATIONS.bills, bills, onBillsChange)}
                </div>
                <div role="rowgroup" aria-label="Monedas" className={styles.col}>
                    {header}
                    <div role="row" className={styles.group}><span role="cell">Monedas</span></div>
                    {rows('coin', CASH_DENOMINATIONS.coins, coins, onCoinsChange)}
                </div>
            </div>
            <div role="row" className={`${styles.row} ${styles.total}`}>
                <span role="cell" className={styles.totalLabel}>Total del fondo inicial</span>
                <span role="cell" className={styles.subtotal} data-testid="opening-total">{formatMoney(total)}</span>
            </div>
        </div>
    );
}
