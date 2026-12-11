import { useState } from 'react';
import { money } from '../waiter/order/orderModel';
import { DENOMINATIONS, countedTotals, type Breakdown } from './cashMath';
import { Keypad } from '../waiter/payment/controls';

type Group = 'nioBills' | 'nioCoins';
const label = (n: number) => String(n).replace(/\.0+$/, '');

/** Inline count of the opening float (NIO bills and coins): tap a denomination, type how many there are. The float is the total of this count. */
export function OpeningCount({ counts, onChange, disabled = false }: { counts: Breakdown; onChange: (next: Breakdown) => void; disabled?: boolean }) {
    const [sel, setSel] = useState<{ group: Group; denom: number } | null>(null);
    const total = countedTotals(counts, 0).totalC / 100;

    const key = (k: string) => {
        if (!sel || k === '.') return;
        const prev = String(counts[sel.group][String(sel.denom)] ?? 0);
        const next = k === '<' ? prev.slice(0, -1) : prev === '0' ? k : prev + k;
        const n = Math.min(Number(next || 0), 9999);
        onChange({ ...counts, [sel.group]: { ...counts[sel.group], [String(sel.denom)]: n } });
    };

    const row = (group: Group, denom: number) => {
        const n = counts[group][String(denom)] ?? 0;
        const kind = group === 'nioBills' ? 'Billete' : 'Moneda';
        return (
            <button key={`${group}-${denom}`} type="button" className="cash-denom" aria-pressed={sel?.group === group && sel.denom === denom} aria-label={`${kind} C$ ${label(denom)}`} disabled={disabled} onClick={() => setSel({ group, denom })}>
                <span className="cash-num">{`C$ ${label(denom)}`}</span>
                <strong className="cash-num cash-cnt" data-zero={n === 0 ? 'true' : undefined}>{`× ${n}`}</strong>
            </button>
        );
    };

    return (
        <div className="cash-count" role="group" aria-label="Contar fondo">
            <div className="cash-denoms">
                <div className="cash-denom-grid">{DENOMINATIONS.nioBills.map((d) => row('nioBills', d))}</div>
                <div className="cash-denom-grid">{DENOMINATIONS.nioCoins.map((d) => row('nioCoins', d))}</div>
            </div>
            <div className="cash-count-side">
                <div className="cash-amount cash-num" aria-live="polite" data-testid="float-total">
                    {money(total)}
                </div>
                {!sel && <p className="muted">Toca un billete o moneda y escribe cuántos hay.</p>}
                <Keypad onKey={key} disabled={!sel || disabled} />
            </div>
        </div>
    );
}
