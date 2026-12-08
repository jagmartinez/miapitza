import api from '../../services/api';

/** Contrato de /advanced/reconciliation/bank/* (conciliación contra estado de cuenta). */

export type SystemSource = 'POS' | 'CAT' | 'DEP';
export type ItemKind = 'CARD' | 'BANK_TRANSFER' | 'DEPOSIT';

export interface StatementLine {
    id: string;
    date: string;
    amount: number;
    reference: string | null;
    description: string;
}

export interface PendingItem {
    key: string;
    source: SystemSource;
    id: number;
    date: string;
    dateKey: string;
    amount: number;
    reference: string | null;
    kind: ItemKind;
    method: string;
    description: string;
    carriedOver: boolean;
}

export interface MatchedGroup {
    group: string;
    mode: 'AUTO' | 'MANUAL';
    bankLine: Omit<StatementLine, 'id'> | null;
    voucher: string | null;
    note: string | null;
    matchedAt: string;
    matchedBy: string | null;
    systemAmount: number;
    bankAmount: number;
    difference: number;
    items: Array<{ key: string; source: SystemSource; id: number; dateKey: string; amount: number; reference: string | null; description: string; kind: ItemKind }>;
}

export interface WorkspaceSummary {
    systemTotal: number;
    systemCount: number;
    matchedSystem: number;
    matchedBank: number;
    matchDifferences: number;
    inTransit: number;
    inTransitCount: number;
    carriedOverPending: number;
    carriedOverMatched: number;
    matchedElsewhere: number;
    matchedOtherPeriod?: number;
    matchedCount: number;
    pendingCount: number;
    reconciledPercent: number;
    byKind: Array<{ kind: ItemKind; system: number; pending: number }>;
}

export interface CloseInfo {
    closedAt: string;
    closedBy: string | null;
    details: { bankTotal: number | null; bankBalance: number | null; notes: string | null; summary: WorkspaceSummary; bankOnlyLines: StatementLine[]; statementImported?: boolean };
}

export interface PaymentScopeInfo {
    /** Métodos tarjeta/transferencia sin cuenta asignada: sus cobros aparecen en todas las cuentas. */
    unassigned: Array<{ id: number; name: string }>;
    assigned: Array<{ id: number; name: string }>;
}

export interface PaymentAccountMethod {
    id: number;
    name: string;
    type: 'CARD' | 'BANK_TRANSFER';
    active: boolean;
    bankAccount: string | null;
}

export interface Workspace {
    period: { key: string; year: number; month: number; start: string; end: string; timeZone: string; bankAccount: string };
    tolerance: number;
    closed: CloseInfo | null;
    paymentScope?: PaymentScopeInfo;
    pending: PendingItem[];
    matched: MatchedGroup[];
    summary: WorkspaceSummary;
}

export interface Suggestion {
    lineId: string;
    itemKeys: string[];
    score: number;
    reasons: string[];
    systemAmount: number;
    bankAmount: number;
}

export interface BankAccountOption {
    bankAccount: string;
    deposits: number;
    lastDepositDate: string | null;
}

export interface PeriodRef {
    bankAccount: string;
    year: number;
    month: number;
}

export interface MatchPayload {
    items: Array<{ source: SystemSource; id: number }>;
    bankLine?: Omit<StatementLine, 'id'> | null;
    voucher?: string | null;
    note?: string | null;
    mode?: 'AUTO' | 'MANUAL';
}

const base = '/advanced/reconciliation/bank';
const data = <T>(p: Promise<{ data: { data: T } }>) => p.then((r) => r.data.data);

export const bankReconciliationApi = {
    accounts: () => data<BankAccountOption[]>(api.get(`${base}/accounts`)),
    workspace: (p: PeriodRef) => data<Workspace>(api.get(`${base}/workspace`, { params: p })),
    parseStatement: (fileName: string, contentBase64: string) =>
        data<{ lines: StatementLine[]; skipped: number }>(api.post(`${base}/statement/parse`, { fileName, contentBase64 })),
    suggest: (p: PeriodRef, lines: StatementLine[], dateWindowDays: number) =>
        data<Suggestion[]>(api.post(`${base}/suggest`, { ...p, lines, dateWindowDays })),
    match: (p: PeriodRef, matches: MatchPayload[]) => data<{ groups: string[]; matched: number }>(api.post(`${base}/match`, { ...p, matches })),
    unmatch: (p: PeriodRef, group: string, reason?: string) => data<{ undone: number }>(api.post(`${base}/unmatch`, { ...p, group, reason })),
    close: (p: PeriodRef, body: { bankTotal: number | null; bankBalance: number | null; notes: string; bankOnlyLines: StatementLine[]; statementImported: boolean }) =>
        data<{ closed: boolean }>(api.post(`${base}/close`, { ...p, ...body })),
    paymentAccounts: () => data<{ methods: PaymentAccountMethod[] }>(api.get(`${base}/payment-accounts`)),
    savePaymentAccounts: (methods: Record<number, string | null>) =>
        data<{ methods: Record<string, string> }>(api.put(`${base}/payment-accounts`, { methods })),
    reopen: (p: PeriodRef, reason: string) => data<{ reopened: boolean }>(api.post(`${base}/reopen`, { ...p, reason })),
    exportReport: async (p: PeriodRef, format: 'xlsx' | 'pdf', body: { bankTotal: number | null; bankBalance: number | null; bankOnlyLines: StatementLine[]; statementImported: boolean }) => {
        const res = await api.post(`${base}/export`, { ...p, ...body, format }, { responseType: 'blob' });
        const type = format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        const blob = new Blob([res.data as BlobPart], { type });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `conciliacion-${p.year}-${String(p.month).padStart(2, '0')}.${format}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
};

export function fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
        reader.onerror = () => reject(reader.error ?? new Error('No se pudo leer el archivo'));
        reader.readAsDataURL(file);
    });
}
