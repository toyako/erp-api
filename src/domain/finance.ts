import type { Allocation, Rma, SalesOrder } from '@erp/contracts';

/**
 * 收付款核销数学（纯函数，金额一律最小货币单位整数，分）：
 * DashboardService、收付款单据 service 与信用额度/账龄共用，口径唯一。
 */

/** 净应收 / 净应付：总额扣已退款，floor 0（退款没有单独的财务单据，在此冲减） */
export function netDue(totalAmount: number, refundedAmount: number): number {
  return Math.max(0, totalAmount - refundedAmount);
}

/** 已核销总额：核销记录金额之和 */
export function allocatedSum(allocations: Pick<Allocation, 'amount'>[]): number {
  return allocations.reduce((n, a) => n + a.amount.amount, 0);
}

/** 剩余应收 / 剩余应付：净额扣已核销，floor 0 */
export function remainingDue(netDueAmount: number, allocatedAmount: number): number {
  return Math.max(0, netDueAmount - allocatedAmount);
}

/**
 * 已退款汇总：按订单汇总已退款（status='refunded'）退货单的退款金额。
 * 退款没有单独的财务单据，财务聚合必须在这里冲减，否则“本月已收”会把已退的钱也算进去。
 */
export function refundedAmountsByOrder(rmas: Rma[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const r of rmas) {
    if (r.status !== 'refunded') continue;
    map.set(r.orderId, (map.get(r.orderId) ?? 0) + r.refundAmount.amount);
  }
  return map;
}

/** 按被核销订单汇总核销额（只计指定方向：receipt → 销售订单，payment → 采购订单） */
export function allocatedByOrderMap(
  allocations: Allocation[],
  docType: Allocation['docType'],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const a of allocations) {
    if (a.docType !== docType) continue;
    map.set(a.orderId, (map.get(a.orderId) ?? 0) + a.amount.amount);
  }
  return map;
}

/**
 * 单据化上线分界：2026-12-07 00:00（Asia/Shanghai）之前创建的单据属于无单据时代，
 * 之后创建的单据必须走收付款单。桥接口径只认分界之前的旧单——否则“入库不再视为
 * 已付”会被新单的无核销状态架空（新单入库无付款时 settled 必须为 0）。
 * 任务原文只写了“无核销的旧单按旧口径”，未写新旧如何区分，此处按 createdAt 分界
 * 实现（演示库 SO/PO-20261129-0001 创建于 2026-11-29，在分界之前）。
 */
export const VOUCHER_CUTOVER_ISO = '2026-12-06T16:00:00.000Z'; // 2026-12-07 00:00 Asia/Shanghai

/**
 * 应收行金额：settled = 该单核销总额（上限净应收），unsettled = 净应收 − 已核销。
 * 历史桥接（2026-12-07 之前无单据时代）：分界之前创建、且 paid / fulfilled、
 * 且没有任何核销记录的订单是单据化之前已付款的旧单（如演示库 SO-20261129-0001），
 * 按旧口径 settled = 净应收、unsettled = 0；新单只能走收款单推进 paid，
 * 所以分界之后创建的 paid 订单无核销只可能是数据异常，不走桥接。
 * 信用额度已用额与账龄的单订单 unsettled 复用同一口径（见 domain/credit.ts）。
 */
export function receivableAmounts(
  order: SalesOrder,
  refundedByOrder: Map<string, number>,
  allocatedByOrder: Map<string, number>,
): { settled: number; unsettled: number } {
  const net = netDue(order.total.amount, refundedByOrder.get(order.id) ?? 0);
  const allocated = allocatedByOrder.get(order.id);
  if (
    (order.status === 'paid' || order.status === 'fulfilled') &&
    allocated === undefined &&
    order.createdAt < VOUCHER_CUTOVER_ISO
  ) {
    return { settled: net, unsettled: 0 };
  }
  const settled = Math.min(allocated ?? 0, net);
  return { settled, unsettled: net - settled };
}
