import type { SeatTarget } from '../../utils/seatAccounts';
import './SeatSelector.css';

interface SeatSelectorProps {
    seats: number;
    value: SeatTarget;
    onChange: (seat: SeatTarget) => void;
}

/** Destino de lo que se agrega: la mesa (compartido) o una silla. */
export default function SeatSelector({ seats, value, onChange }: SeatSelectorProps) {
    const options: SeatTarget[] = [null, ...Array.from({ length: seats }, (_, index) => index + 1)];
    return (
        <div className="seat-selector" role="radiogroup" aria-label="Agregar productos a">
            {options.map((seat) => (
                <button
                    key={seat ?? 'mesa'}
                    type="button"
                    role="radio"
                    aria-checked={value === seat}
                    className={`seat-selector__chip${value === seat ? ' is-active' : ''}`}
                    onClick={() => onChange(seat)}
                >
                    {seat == null ? 'Mesa' : `Silla ${seat}`}
                </button>
            ))}
        </div>
    );
}
