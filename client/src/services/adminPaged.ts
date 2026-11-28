import api from './api';
import { normalizePaged, type PagedParams, type PagedResult } from '../hooks/usePagedQuery';

/**
 * Fetchers paginados del módulo admin (contrato opt-in del servidor:
 * `{ success, data: [], pagination, ...extra }`). Se usan con `usePagedQuery`.
 */
const get = <T>(url: string) => (params: PagedParams): Promise<PagedResult<T>> =>
  api.get(url, { params }).then((r) => normalizePaged<T>(r.data));

/** GET /users?q&role&status&page&limit → extra.counts = { all, ACTIVE, INACTIVE } (ignora el filtro de estado). */
export const fetchUsersPage = <T>(params: PagedParams) => get<T>('/users')(params);

/** GET /advanced/reconciliation/pending?page&limit&branchId */
export const fetchPendingReconciliationsPage = <T>(params: PagedParams) => get<T>('/advanced/reconciliation/pending')(params);

/** GET /advanced/reconciliation/deposits?page&limit&branchId */
export const fetchBankDepositsPage = <T>(params: PagedParams) => get<T>('/advanced/reconciliation/deposits')(params);

/** GET /pedidosya/webhook-logs?status&q&page&limit → extra.counts = { all, RECEIVED, PROCESSED, FAILED, IGNORED } */
export const fetchPedidosYaWebhookLogsPage = <T>(params: PagedParams) => get<T>('/pedidosya/webhook-logs')(params);

/** GET /pedidosya/order-syncs?q&page&limit */
export const fetchPedidosYaOrderSyncsPage = <T>(params: PagedParams) => get<T>('/pedidosya/order-syncs')(params);
