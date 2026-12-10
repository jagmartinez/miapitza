import { useRef, type CSSProperties } from 'react';
import type { TableState } from './tableState';

const LONG_PRESS_MS = 500;
const STATE_LABEL: Record<TableState, string> = { free: 'libre', occupied: 'ocupada', ready: 'pedido listo', due: 'por cobrar' };

export interface TableTileProps {
    id: number;
    label: string;
    state: TableState;
    /** Up to three short lines; each is clipped with an ellipsis. */
    lines: string[];
    style: CSSProperties;
    grouped?: boolean;
    /** Non-valid destination while choosing a target table. */
    dimmed?: boolean;
    onTap: () => void;
    onLongPress?: () => void;
    /** Waiter's color (#rgb / #rrggbb); ignored when not a valid hex. */
    waiterColor?: string | null;
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function TableTile({ id, label, state, lines, style, grouped, dimmed, onTap, onLongPress, waiterColor }: TableTileProps) {
    const color = state !== 'free' && waiterColor && HEX.test(waiterColor.trim()) ? waiterColor.trim() : null;
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const fired = useRef(false);

    const clear = () => {
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
    };
    const startPress = () => {
        fired.current = false;
        clear();
        if (!onLongPress) return;
        timer.current = setTimeout(() => {
            timer.current = null;
            fired.current = true;
            onLongPress();
        }, LONG_PRESS_MS);
    };

    return (
        <button
            type="button"
            className={`tile${grouped ? ' tile-grouped' : ''}${dimmed ? ' tile-dim' : ''}${color ? ' tile-waiter' : ''}`}
            data-testid={`tile-${id}`}
            data-state={state}
            aria-label={`Mesa ${label}, ${STATE_LABEL[state]}`}
            aria-disabled={dimmed || undefined}
            style={color ? ({ ...style, '--waiter': color } as CSSProperties) : style}
            onPointerDown={startPress}
            onPointerUp={clear}
            onPointerLeave={clear}
            onPointerCancel={clear}
            // Android WebView raises contextmenu on a long press: treat it as ours and never show the system menu.
            onContextMenu={(e) => {
                e.preventDefault();
                if (!fired.current && onLongPress) {
                    clear();
                    fired.current = true;
                    onLongPress();
                }
            }}
            onClick={() => {
                if (fired.current) {
                    fired.current = false;
                    return;
                }
                onTap();
            }}
        >
            {lines.slice(0, 3).map((text, i) => (
                <span key={i} className={`tile-line${i === 0 ? ' tile-num' : i === 1 ? ' tile-status' : ''}`}>
                    {text}
                </span>
            ))}
        </button>
    );
}
