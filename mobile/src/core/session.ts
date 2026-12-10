import { appEvents } from './events';
import type { CodePage } from '@web/printing/escpos';
import type { PendingConfirmEntry, PendingConfirmStore } from '@web/printing/kitchenCycle';

/** Shape of `data.user` returned by POST /api/auth/login, pin-login and device-login. */
export interface LoginUser {
    id: number;
    name: string;
    email: string;
    username: string;
    role: { id: number; name: string };
    /** Every role of the user. The server login sends `{ id, name }` objects; older payloads/tests use plain names. */
    roles: Array<string | { id?: number; name: string }>;
    branchId: number | null;
    companyId: number | null;
    company?: unknown;
    color?: string | null;
    accountType?: string;
    employeeId?: number;
    permissions: unknown;
}

export type Session = {
    token: string;
    user: LoginUser;
    issuedAt: number;
    /** Personal-phone login flags: the server blocks everything but change-password while either is set. */
    mustChangePassword?: boolean;
    passwordExpired?: boolean;
    sessionTimeoutMinutes?: number;
    /** PIN login with a temporary PIN assigned by an admin: the tablet must ask for a new one first. */
    pinMustChange?: boolean;
};

export interface SecureStore {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
}

export function memoryStore(): SecureStore {
    const data = new Map<string, string>();
    return {
        async get(key) {
            return data.get(key) ?? null;
        },
        async set(key, value) {
            data.set(key, value);
        },
        async remove(key) {
            data.delete(key);
        },
    };
}

/**
 * Android Keystore / iOS Keychain backed storage via
 * @aparajita/capacitor-secure-storage (6.x matches Capacitor 6). Loaded lazily so
 * it stays out of the initial bundle. Tokens are never written to localStorage.
 * An unreadable value (lost Keystore key, plugin failure) reads as absent so the
 * app falls back to setup / PIN instead of bricking; writes still throw so the
 * session store can report them.
 */
export function nativeSecureStore(): SecureStore {
    // Resolve to the module, never to the plugin itself: a Capacitor plugin is a
    // Proxy whose `.then` throws ("SecureStorage.then() is not implemented"), so
    // resolving a promise with it would break every read and write.
    const plugin = () => import('@aparajita/capacitor-secure-storage');
    return {
        async get(key) {
            try {
                const value = await (await plugin()).SecureStorage.getItem(key);
                return typeof value === 'string' ? value : null;
            } catch {
                return null;
            }
        },
        async set(key, value) {
            await (await plugin()).SecureStorage.setItem(key, value);
        },
        async remove(key) {
            try {
                await (await plugin()).SecureStorage.removeItem(key);
            } catch {
                // Nothing readable to remove, or the plugin failed: the key is as good as gone.
            }
        },
    };
}

const SESSION_KEY = 'session';
const DEVICE_TOKEN_KEY = 'deviceToken';
const DEVICE_TYPE_KEY = 'deviceType';
const BRANCH_NAME_KEY = 'branchName';
const BRANCH_ID_KEY = 'branchId';
const PRINTER_CONFIG_KEY = 'printer.config.v1';
const PRINT_CONFIRM_KEY = 'printer.pendingConfirm.v1';

/** Bluetooth thermal printer paired to this tablet. */
export interface DevicePrinterConfig {
    address: string;
    name: string;
    role: 'SALON' | 'COCINA';
    codePage: CodePage;
    codePageIndex: number;
}

const CODE_PAGES: readonly string[] = ['CP850', 'CP858', 'WPC1252'];

function parsePrinterConfig(raw: string | null): DevicePrinterConfig | null {
    if (!raw) return null;
    try {
        const c = JSON.parse(raw) as Partial<DevicePrinterConfig>;
        const ok =
            typeof c?.address === 'string' && c.address &&
            typeof c.name === 'string' &&
            (c.role === 'SALON' || c.role === 'COCINA') &&
            typeof c.codePage === 'string' && CODE_PAGES.includes(c.codePage) &&
            typeof c.codePageIndex === 'number' && Number.isInteger(c.codePageIndex);
        return ok ? (c as DevicePrinterConfig) : null;
    } catch {
        return null;
    }
}

export type DeviceType = 'SERVICE_TABLET' | 'KITCHEN_TABLET' | 'PERSONAL';
const DEVICE_TYPES: readonly string[] = ['SERVICE_TABLET', 'KITCHEN_TABLET', 'PERSONAL'];

export function createSessionStore(store: SecureStore) {
    // Write-through cache: after the first read, the Keystore is only written to.
    const cache = new Map<string, string | null>();

    /** Non-secret diagnostic: which operation failed, never the value. */
    const reportFailure = (op: 'read' | 'write' | 'remove', key: string) =>
        appEvents.emit('storage-error', { op, key });

    async function read(key: string): Promise<string | null> {
        if (cache.has(key)) return cache.get(key) ?? null;
        let value: string | null = null;
        try {
            value = await store.get(key);
        } catch {
            reportFailure('read', key);
        }
        // A write that landed while the read was in flight wins.
        if (!cache.has(key)) cache.set(key, value);
        return cache.get(key) ?? null;
    }

    async function write(key: string, value: string): Promise<void> {
        cache.set(key, value); // memory first: the app keeps working if the Keystore fails
        try {
            await store.set(key, value);
        } catch {
            reportFailure('write', key);
        }
    }

    async function remove(key: string): Promise<void> {
        cache.set(key, null);
        try {
            await store.remove(key);
        } catch {
            reportFailure('remove', key);
        }
    }

    // Read-modify-write of the pending confirmations must not interleave.
    let confirmChain: Promise<unknown> = Promise.resolve();
    const confirmLocked = <T>(fn: () => Promise<T>): Promise<T> => {
        const next = confirmChain.then(fn, fn);
        confirmChain = next.catch(() => undefined);
        return next;
    };
    async function readConfirms(): Promise<PendingConfirmEntry[]> {
        try {
            const parsed = JSON.parse((await read(PRINT_CONFIRM_KEY)) ?? '[]') as unknown;
            return Array.isArray(parsed)
                ? parsed.filter((e): e is PendingConfirmEntry => typeof e?.jobId === 'number' && typeof e?.token === 'string')
                : [];
        } catch {
            return [];
        }
    }
    const confirmStore: PendingConfirmStore = {
        list: () => confirmLocked(readConfirms),
        add: (entry) =>
            confirmLocked(async () => {
                const list = (await readConfirms()).filter((e) => e.jobId !== entry.jobId);
                await write(PRINT_CONFIRM_KEY, JSON.stringify([...list, entry]));
            }),
        remove: (jobId) =>
            confirmLocked(async () => {
                const list = await readConfirms();
                const next = list.filter((e) => e.jobId !== jobId);
                if (next.length !== list.length) await write(PRINT_CONFIRM_KEY, JSON.stringify(next));
            }),
    };

    return {
        async load(): Promise<Session | null> {
            const raw = await read(SESSION_KEY);
            if (!raw) return null;
            try {
                const parsed = JSON.parse(raw) as Session;
                return typeof parsed?.token === 'string' && parsed.token ? parsed : null;
            } catch {
                return null;
            }
        },
        save: (session: Session): Promise<void> => write(SESSION_KEY, JSON.stringify(session)),
        /** Drops only the user session; the paired device token survives. The memory copy goes synchronously. */
        clear: (): Promise<void> => remove(SESSION_KEY),
        deviceToken: (): Promise<string | null> => read(DEVICE_TOKEN_KEY),
        saveDeviceToken: (token: string): Promise<void> => write(DEVICE_TOKEN_KEY, token),
        async deviceType(): Promise<DeviceType | null> {
            const value = await read(DEVICE_TYPE_KEY);
            return value && DEVICE_TYPES.includes(value) ? (value as DeviceType) : null;
        },
        saveDeviceType: (type: DeviceType): Promise<void> => write(DEVICE_TYPE_KEY, type),
        /** Branch name of this paired device (display only); null when the server never sent it. */
        branchName: (): Promise<string | null> => read(BRANCH_NAME_KEY),
        saveBranchName: (name: string): Promise<void> => write(BRANCH_NAME_KEY, name),
        /** Branch id stored at pairing; fallback for when the logged-in user has no branchId. */
        async branchId(): Promise<number | null> {
            const n = Number(await read(BRANCH_ID_KEY));
            return Number.isInteger(n) && n > 0 ? n : null;
        },
        saveBranchId: (id: number): Promise<void> => write(BRANCH_ID_KEY, String(id)),
        async printerConfig(): Promise<DevicePrinterConfig | null> {
            return parsePrinterConfig(await read(PRINTER_CONFIG_KEY));
        },
        savePrinterConfig: (config: DevicePrinterConfig): Promise<void> => write(PRINTER_CONFIG_KEY, JSON.stringify(config)),
        clearPrinterConfig: (): Promise<void> => remove(PRINTER_CONFIG_KEY),
        pendingPrintConfirms: (): PendingConfirmStore => confirmStore,
        /** Unpairs the device (revoked or reset): token, type, branch and printer config go together; pending print confirmations stay (idempotent). */
        async clearDevice(): Promise<void> {
            await Promise.all([remove(DEVICE_TOKEN_KEY), remove(DEVICE_TYPE_KEY), remove(BRANCH_NAME_KEY), remove(BRANCH_ID_KEY), remove(PRINTER_CONFIG_KEY)]);
        },
    };
}

export type SessionStore = ReturnType<typeof createSessionStore>;
