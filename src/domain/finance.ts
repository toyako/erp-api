import type { Allocation } from '@erp/contracts';

/**
 * 收付款核销数学（纯函数，金额一律最小货币单位整数，分）：
 * DashboardService 与收付款单据 service 共用，口径唯一。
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
