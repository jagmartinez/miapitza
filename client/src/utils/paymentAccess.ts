/** Branch open shift a waiter without an own shift may charge cash into. */
export interface CentralShiftScope {
    id?: number;
    userName?: string;
    branchId?: number;
    requiresClose?: boolean;
}

export interface CashShiftScope {
    hasActiveShift?: boolean;
    centralShift?: CentralShiftScope | null;
    requiresClose?: boolean;
    shift?: {
        cashRegister?: {
            branch?: { id?: number } | null;
        } | null;
    } | null;
}

/** Mirrors PaymentService's persisted semantic method contract. */
export function isCashPaymentMethodType(type: string | null | undefined): boolean {
    return type === 'CASH';
}

/** Cash must post into an open, current shift of the order branch: the user's own, or else the branch central one. */
export function hasUsableCashShift(status: CashShiftScope | null | undefined, orderBranchId?: number | null): boolean {
    if (!orderBranchId) return false;
    if (status?.hasActiveShift) {
        return !status.requiresClose && status.shift?.cashRegister?.branch?.id === orderBranchId;
    }
    const central = status?.centralShift;
    return Boolean(central && central.branchId === orderBranchId && central.requiresClose === false);
}

/** Notice for a non-cashier without own shift when the branch central shift cannot take cash; null otherwise. */
export function centralShiftNotice(status: CashShiftScope | null | undefined, orderBranchId: number | null | undefined, isCashier: boolean): string | null {
    if (isCashier) return null;
    if (!status) return 'No se pudo verificar el estado de la caja. Revisa la conexión e inténtalo de nuevo.';
    if (status.hasActiveShift || hasUsableCashShift(status, orderBranchId)) return null;
    const central = status.centralShift;
    if (central && central.branchId === orderBranchId && central.requiresClose) {
        return `La caja abierta de ${central.userName ?? 'otro usuario'} es de otro día: pídele que la cierre y abra una nueva.`;
    }
    return 'No hay caja abierta en esta sucursal: pide al cajero que abra turno.';
}

/** The "sin turno" warning applies to a missing/closed-over shift, never when the branch central shift can take cash. */
export function needsShiftWarning(status: CashShiftScope, branchId?: number | null): boolean {
    return (!status.hasActiveShift || Boolean(status.requiresClose)) && !hasUsableCashShift(status, branchId);
}
