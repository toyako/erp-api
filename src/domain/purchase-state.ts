import { PURCHASE_ORDER_TRANSITIONS, type PurchaseOrderStatus } from '@erp/contracts';
import { canTransition } from './state-machine';
import { DomainError } from './ports';

/**
 * 采购单状态机：contracts 的 PURCHASE_ORDER_TRANSITIONS 为正向流转真源，
 * 本地在此基础上补三条回退边（流程整改 C2，contracts 本波次不改）：
 * - rejected -> draft：驳回后回草稿修改再提交（rejectReason 保留可查）；
 * - received -> partially_received / approved、partially_received -> approved：
 *   入库单作废后按剩余入库量回落（全作废回 approved，部分作废回 partially_received）。
 * 注意回退边只供回草稿 / 入库作废内部使用：审核通过仍由 service 显式守卫
 * 「仅 submitted 可审」，不能借 partially_received -> approved 这条边直达。
 */
export const PURCHASE_ORDER_TRANSITIONS_EXTENDED: Record<
  PurchaseOrderStatus,
  readonly PurchaseOrderStatus[]
> = {
  ...PURCHASE_ORDER_TRANSITIONS,
  partially_received: ['received', 'cancelled', 'approved'],
  received: ['partially_received', 'approved'],
  rejected: ['draft'],
};

export function assertPurchaseTransition(from: PurchaseOrderStatus, to: PurchaseOrderStatus): void {
  if (!canTransition(PURCHASE_ORDER_TRANSITIONS_EXTENDED, from, to)) {
    throw new DomainError(
      'INVALID_STATE',
      `采购订单状态 ${from} 不允许迁移到 ${to}`,
      409,
    );
  }
}
