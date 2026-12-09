export type KitchenBatchStatus = 'SENT_TO_KITCHEN' | 'IN_PREPARATION' | 'READY' | string;

export interface KitchenLine {
    id: number;
    quantity: number;
    notes?: string | null;
    status?: 'PENDING' | 'IN_PROGRESS' | 'DONE' | string;
    sentAt?: string;
    voidedQuantity?: number | null;
    voidedAt?: string | null;
    menuItem?: { name?: string; categoryId?: number | null } | null;
    modifiers?: Array<{ name: string; price?: number }>;
    /** Cuentas por silla: null = the table. */
    seat?: number | null;
    /** Table the line came from. Only a join or a partial transfer stamps it (a full transfer does not); it differs from the batch's table only then. */
    originTableId?: number | null;
    /** Number of the table in `originTableId`, sent by the server (the kitchen account cannot read the tables). Null or absent: unknown, or an older server. */
    originTableNumber?: string | null;
}

/** One kitchen batch (tanda): the unit of the KDS. An order can have several. */
export interface KitchenBatch {
    id: number;
    kitchenBatchId: number;
    status: KitchenBatchStatus;
    table?: { number: number | string } | null;
    tableId?: number | null;
    user?: { id: number; name: string; color?: string | null } | null;
    orderType: string;
    customerName?: string | null;
    createdAt: string;
    items: KitchenLine[];
    kitchenBatchSequence?: number | null;
    kitchenReadyAt?: string | null;
    kitchenReleasedAt?: string | null;
    /** COMANDA print job of the batch; null before the job exists (older batches). */
    printJobId?: number | null;
    /** Null while the COMANDA has not been printed. */
    printedAt?: string | null;
}

export interface KitchenConfig {
    warningMinutes: number;
    urgentMinutes: number;
}

export const batchKey = (b: Pick<KitchenBatch, 'id' | 'kitchenBatchId'>): string => `${b.id}:${b.kitchenBatchId}`;
