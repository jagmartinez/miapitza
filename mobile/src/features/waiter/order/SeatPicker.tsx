import { Sheet } from '../tables/Sheet';
import { seatLabel } from './seats';

const seatsOf = (count: number) => Array.from({ length: Math.max(0, count) }, (_, i) => i + 1);

/** "Agregar a: Mesa | 1 | 2 …": where the next product goes (cuentas por silla). Every option is visible: the chips wrap, never scroll. */
export function SeatBar({ count, active, onSelect }: { count: number; active: number | null; onSelect: (seat: number | null) => void }) {
    return (
        <div className="seat-bar">
            <span className="seat-bar-label muted">Agregar a</span>
            <div className="seat-bar-chips" role="radiogroup" aria-label="Agregar productos a">
                <button type="button" role="radio" aria-checked={active === null} className="seat-chip" onClick={() => onSelect(null)}>
                    Mesa
                </button>
                {seatsOf(count).map((seat) => (
                    <button key={seat} type="button" role="radio" aria-checked={active === seat} aria-label={`Silla ${seat}`} className="seat-chip" onClick={() => onSelect(seat)}>
                        {seat}
                    </button>
                ))}
            </div>
        </div>
    );
}

/** Pick another seat for one line: Mesa or Silla N; the current one is disabled. */
export function SeatSheet({ name, count, current, onPick, onClose }: { name: string; count: number; current: number | null; onPick: (seat: number | null) => void; onClose: () => void }) {
    return (
        <Sheet label={`Cambiar silla de ${name}`} title="Cambiar silla" subtitle={name} onClose={onClose}>
            <div className="seat-sheet-grid">
                <button type="button" className="btn btn-outline" disabled={current === null} onClick={() => onPick(null)}>
                    Mesa
                </button>
                {seatsOf(count).map((seat) => (
                    <button key={seat} type="button" className="btn btn-outline" disabled={current === seat} onClick={() => onPick(seat)}>
                        {seatLabel(seat)}
                    </button>
                ))}
            </div>
        </Sheet>
    );
}
