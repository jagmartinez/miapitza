/** Wire types of the caja API. Fields the server redacts for a blind cashier (open shift) are optional: never compute them client-side. */

export type CashErrorCode =
    | 'CASH_SHIFT_ALREADY_OPEN'
    | 'CASH_REGISTER_OCCUPIED'
    | 'CASH_COUNT_MISMATCH'
    | 'CASH_EXCHANGE_RATE_REQUIRED'
    | 'CASH_INVALID_BREAKDOWN'
    | 'CASH_NOTE_REQUIRED'
    | 'CASH_CLOSE_REASON_REQUIRED'
    | 'CASH_DIFF_EXCEEDS_TOLERANCE'
    | 'CASH_SHIFT_ALREADY_CLOSED'
    /** Client side: cash calls need a connection and are never queued. */
    | 'CASH_OFFLINE';

export const CASH_ERROR_CODES: ReadonlySet<string> = new Set<CashErrorCode>([
    'CASH_SHIFT_ALREADY_OPEN',
    'CASH_REGISTER_OCCUPIED',
    'CASH_COUNT_MISMATCH',
    'CASH_EXCHANGE_RATE_REQUIRED',
    'CASH_INVALID_BREAKDOWN',
    'CASH_NOTE_REQUIRED',
    'CASH_CLOSE_REASON_REQUIRED',
    'CASH_DIFF_EXCEEDS_TOLERANCE',
    'CASH_SHIFT_ALREADY_CLOSED',
]);

export class CashError extends Error {
    constructor(
        readonly code: CashErrorCode,
        message: string,
        readonly extras: { occupiedBy?: { id: number; name: string }; closedByMe?: boolean; status?: number } = {},
    ) {
        super(message);
        this.name = 'CashError';
    }
    get occupiedBy() {
        return this.extras.occupiedBy;
    }
    get closedByMe() {
        return this.extras.closedByMe;
    }
}

export interface CashRegisterRow {
    id: number;
    name: string;
    branchId: number;
    branch?: { id: number; name: string; code?: string };
    status: 'OPEN' | 'CLOSED';
    activeShift: { id: number; startDate: string; userId: number; user?: { id: number; name: string } } | null;
}

/** Body of POST /cash-shifts/open. `openingCount` (NIO bills and coins) must add up to `startAmount`. */
export interface OpenShiftBody {
    cashRegisterId: number;
    startAmount: number;
    openingCount?: { bills: CountRow[]; coins: CountRow[] };
}

export interface CashShiftInfo {
    id: number;
    cashRegisterId: number;
    userId: number;
    startDate: string;
    endDate: string | null;
    startAmount: number | string;
    cashRegister?: { id: number; name: string; branch?: { id: number; name: string } };
    user?: { id: number; name: string };
    [extra: string]: unknown;
}

export interface ActiveShiftStatus {
    hasActiveShift: boolean;
    shift: CashShiftInfo | null;
    requiresClose: boolean;
    message: string | null;
}

export interface SuggestedFloat {
    suggested: number | null;
    fromShiftId: number | null;
}

export interface CashSettings {
    exchangeRateUsd: number;
    tolerance: number;
}

export interface ShiftSummary {
    shift: CashShiftInfo & { movements?: CashMovementRow[] };
    summary: {
        startAmount: number;
        totalIn: number;
        totalOut: number;
        grossSalesCash: number;
        cashRefunds: number;
        totalSalesCash: number;
        otherIncome: number;
        otherOutflows: number;
        movementCount: number;
        /** Sales of the shift by payment method, when the server provides them (cash sales are always in totalSalesCash). */
        salesByMethod?: { cash: number; card: number; transfer: number; paymentCount: number };
        /** Omitted for a blind cashier while the shift is open. */
        expectedBalance?: number;
        expectedAmount?: number;
        actualBalance?: number | null;
        difference?: number | null;
    };
}

export interface CashMovementRow {
    id: number;
    type: 'IN' | 'OUT';
    amount: number | string;
    description?: string | null;
    reference?: string | null;
    documentType?: string | null;
    createdAt: string;
}

export interface MovementInput {
    type: 'IN' | 'OUT';
    amount: number;
    documentType?: 'FACTURA' | 'RECIBO_GASTO' | 'RECIBO_CAJA' | 'NOTA_CREDITO' | 'NOTA_DEBITO';
    description: string;
    /** Why the money moved. Folded into `description` (the server rejects unknown keys and `reference` is for document refs). */
    reason?: string;
    documentNumber?: string;
    documentDate?: string;
    supplierId?: number;
}

export interface CountRow {
    denomination: number;
    count: number;
}

export interface CountBody {
    bills: CountRow[];
    coins: CountRow[];
    usdBills?: CountRow[];
    exchangeRate?: number;
}

export interface ClosePayload extends CountBody {
    endAmount: number;
    notes?: string;
    forceClose?: boolean;
}

export interface CountResult {
    counted: { bills: number; coins: number; usdBills: number; usdInCordobas: number; total: number };
    status?: 'CUADRADO' | 'SOBRANTE' | 'FALTANTE';
    withinTolerance?: boolean;
    /** Omitted for a blind cashier. */
    expected?: number;
    difference?: number;
}

export interface ClosePreview {
    countedAmount: number;
    countedBreakdown: { bills: number; coins: number; usdBills: number; usdInCordobas: number; exchangeRate: number };
    notes: string;
    status?: 'CUADRADO' | 'SOBRANTE' | 'FALTANTE';
    withinTolerance?: boolean;
    requiresNote?: boolean;
    exceedsTolerance?: boolean;
    /** Server verdict: closing a colleague's shift of today needs a reason (the note). Takes precedence over the client's guess. */
    closeReasonRequired?: boolean;
    tolerance?: number;
    /** Omitted for a blind cashier. */
    expectedAmount?: number;
    difference?: number;
    absoluteDifference?: number;
}

export interface CountLine {
    denomination: number;
    count: number;
}

/** GET /cash-arqueo/:shiftId/report. For a CLOSED shift it is complete for every role (the blind rule applies only while open). */
export interface ShiftReport {
    shift: {
        id?: number;
        cashRegister?: string;
        user?: string;
        startDate?: string;
        endDate?: string | null;
        closedBy?: { id: number; name: string } | null;
        forceClosed?: boolean;
        closingExchangeRate?: number | null;
        status?: 'ABIERTO' | 'CERRADO';
        /** Closing note, when the server provides it. */
        notes?: string | null;
        [extra: string]: unknown;
    };
    /** Sales of the shift by payment method (shift window and branch) and the discounts and tips of the orders paid in it. */
    salesByMethod?: { cash: number; card: number; transfer: number; paymentCount: number };
    discounts?: number;
    tips?: number;
    /** Sales summary of the closing report; absent on an older API. */
    totals?: { ordersPaid: number; invoices: number; averageTicket: number; voids: { count: number; amount: number } };
    byWaiter?: { userId?: number | null; name: string; cash: number; card: number; transfer: number; total: number }[];
    /** Cash the drawer got or lost without a payment row; byWaiter cash + this = cash sales. */
    cashOther?: number;
    byCategory?: { name: string; quantity: number; amount: number }[];
    byProduct?: { name: string; quantity: number; amount: number }[];
    header?: { companyName: string; ruc?: string | null; branchName: string; branchAddress?: string; branchPhone?: string };
    amounts: Record<string, number | null | undefined>;
    movements: { in: unknown[]; out: unknown[] };
    counts: { bills: CountLine[]; coins: CountLine[]; usdBills: CountLine[] };
    /** Opening float count (NIO); null or absent when the shift was opened without a count. */
    openingCount?: { bills: CountLine[]; coins: CountLine[] } | null;
    reconciliation: { isBalanced?: boolean; surplus?: number; deficit?: number };
    report: { title: string; generatedAt: string; summary: string };
}

export type CloseResult = { alreadyClosed: false; shift: CashShiftInfo } | { alreadyClosed: true };

export interface HistoryQuery {
    registerId?: number;
    from?: string;
    to?: string;
}
