/**
 * Etiqueta de la silla de una línea (cuentas por silla). `null` si la línea es de la mesa.
 * Con mesa de origen (línea traída de otra mesa) se antepone su número: "M2 · Silla 2".
 */
export function seatLabel(seat: number | null | undefined, originTableNumber?: string | null): string | null {
    if (seat === null || seat === undefined) return null;
    return originTableNumber ? `${originTableNumber} · Silla ${seat}` : `Silla ${seat}`;
}
