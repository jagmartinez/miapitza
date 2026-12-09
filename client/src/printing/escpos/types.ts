// Contrato de impresión de cocina: copia idéntica en el servidor (salvo esta línea); lo vigila una prueba de contrato.
export interface KitchenTicketLine {
    quantity: number;
    name: string;
    modifiers: string[];
    notes: string | null;
    originTableNumber: string | null;
    /** Cuentas por silla: silla de la línea (null = de la mesa). Ausente en snapshots anteriores. */
    seat?: number | null;
}

export interface KitchenTicket {
    orderNumber: string;
    table: string;
    waiter: string;
    time: string;
    batchSequence: number;
    items: KitchenTicketLine[];
    notes: string | null;
}

export type KitchenNoticeKind = 'ANULACION' | 'CANCELACION' | 'CAMBIO_MESA';

export interface KitchenNoticeLine {
    name: string;
    modifiers: string[];
    notes: string | null;
    voidedQuantity: number;
    remainingQuantity: number;
    /** Cuentas por silla: silla de la línea (null = de la mesa). Ausente en avisos anteriores. */
    seat?: number | null;
    /** Número de la mesa de origen cuando la línea vino de otra mesa (como en la comanda). */
    originTableNumber?: string | null;
}

export interface KitchenNotice {
    kind: KitchenNoticeKind;
    orderNumber: string;
    table: string;
    fromTable?: string;
    toTable?: string;
    at: string;
    actor: string;
    reason: string | null;
    lines: KitchenNoticeLine[];
}

export type KitchenPrintPayload = { kind: 'COMANDA'; ticket: KitchenTicket } | { kind: KitchenNoticeKind; notice: KitchenNotice };
