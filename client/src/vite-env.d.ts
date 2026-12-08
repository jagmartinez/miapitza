/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_WS_URL?: string;
    readonly VITE_API_PROXY_ENABLED?: string;
    readonly VITE_API_URL?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}

/** Identificador de la compilación (vite.config.ts). */
declare const __APP_BUILD__: string;
