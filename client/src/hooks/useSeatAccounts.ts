import { useEffect, useState } from 'react';
import { fetchResolved } from '../services/settingsScope';

// Caché corta: si un administrador cambia el ajuste, el POS lo toma en un minuto sin recargar.
const CACHE_MS = 60_000;
const cache = new Map<number, { value: boolean; at: number }>();
const cached = (branchId: number) => {
    const hit = cache.get(branchId);
    return hit && Date.now() - hit.at < CACHE_MS ? hit.value : undefined;
};

/** "Cuentas por silla" encendido en la sucursal. Apagado mientras carga o si falla. */
export function useSeatAccounts(branchId: number | null | undefined): boolean {
    const [enabled, setEnabled] = useState<boolean>(() => (branchId != null ? cached(branchId) ?? false : false));
    useEffect(() => {
        if (branchId == null) { setEnabled(false); return; }
        const hit = cached(branchId);
        if (hit !== undefined) { setEnabled(hit); return; }
        let alive = true;
        setEnabled(false);
        fetchResolved(branchId)
            .then((payload) => {
                const value = String((payload as { values?: Record<string, { value?: unknown }> })?.values?.['tables.seatAccounts']?.value ?? 'false') === 'true';
                cache.set(branchId, { value, at: Date.now() });
                if (alive) setEnabled(value);
            })
            .catch(() => { if (alive) setEnabled(false); });
        return () => { alive = false; };
    }, [branchId]);
    return enabled;
}
