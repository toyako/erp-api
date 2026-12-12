import type {
  Customer,
  ReceivableAgingBucket,
  SalesOrder,
} from '@erp/contracts';
import { receivableAmounts } from './finance';
import { DomainError } from './ports';
import { dateInTimezone, todayInTimezone } from './timezone';

/**
 * 客户信用额度与应收账龄（纯函数，金额一律最小货币单位整数，分）：
 * - 单订单 unsettled 复用 domain/finance.ts 的 receivableAmounts 口径
 *   （净应收=总额−退款 floor 0；已核销=min(核销和,净应收)；
 *   2026-12-07 分界前 paid/fulfilled 且无核销的旧单 unsettled=0）；
 * - 已用额度 creditUsed = draft/confirmed/paid/fulfilled 订单 unsettled 之和
 *   （含草稿：建单即占额度、取消自动释放；与财务应收的区别仅在含 draft）；
 * - 当前应收 receivableTotal = confirmed/paid/fulfilled 订单 unsettled 之和
 *   （与应收明细同口径）；
 * - 账龄起算 = 订单 createdAt 自然日（Asia/Shanghai），ageDays = 今天 − 下单日
 *   （自然日差，≥0），只统计 unsettled>0 且 confirmed/paid/fulfilled 的订单。
 * 调用方负责先按客户过滤订单（无 customerId 的散客订单不进任何客户汇总）。
 */

/** 占额度的订单状态：草稿建单即占，取消自动释放（cancelled 不计） */
export const CREDIT_USED_STATUSES: readonly SalesOrder['status'][] = [
  'draft',
  'confirmed',
  'paid',
  'fulfilled',
];

/** 当前应收 / 账龄覆盖的订单状态（不含草稿） */
export const RECEIVABLE_STATUSES: readonly SalesOrder['status'][] = [
  'confirmed',
  'paid',
  'fulfilled',
];

function sumUnsettled(
  orders: SalesOrder[],
  statuses: readonly SalesOrder['status'][],
  refundedByOrder: Map<string, number>,
  allocatedByOrder: Map<string, number>,
): number {
  return orders
    .filter((o) => statuses.includes(o.status))
    .reduce(
      (n, o) => n + receivableAmounts(o, refundedByOrder, allocatedByOrder).unsettled,
      0,
    );
}

/** 已用额度（分）：含草稿，见文件头口径 */
export function creditUsedAmount(
  orders: SalesOrder[],
  refundedByOrder: Map<string, number>,
  allocatedByOrder: Map<string, number>,
): number {
  return sumUnsettled(orders, CREDIT_USED_STATUSES, refundedByOrder, allocatedByOrder);
}

/** 当前应收（分）：不含草稿，见文件头口径 */
export function receivableTotalAmount(
  orders: SalesOrder[],
  refundedByOrder: Map<string, number>,
  allocatedByOrder: Map<string, number>,
): number {
  return sumUnsettled(orders, RECEIVABLE_STATUSES, refundedByOrder, allocatedByOrder);
}

/** 是否超额度：creditLimit 非 null 且已用 > 额度（等号不算超） */
export function isOverLimit(
  customer: Pick<Customer, 'creditLimit'>,
  usedAmount: number,
): boolean {
  return customer.creditLimit !== null && usedAmount > customer.creditLimit.amount;
}

/**
 * 账龄天数：订单 createdAt 在租户时区（Asia/Shanghai）的自然日与今天的自然日差，≥0。
 * today 为 'YYYY-MM-DD'（缺省取租户时区今天），便于测试固定日期。
 */
export function calcAgeDays(
  createdAt: string,
  today: string = todayInTimezone(),
): number {
  const orderDate = dateInTimezone(createdAt);
  const toMs = (d: string) =>
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.max(0, Math.round((toMs(today) - toMs(orderDate)) / 86400000));
}

/** 账龄分桶：within30: 0–30，days31to60: 31–60，days61to90: 61–90，over90: ≥91 */
export function agingBucket(ageDays: number): ReceivableAgingBucket {
  if (ageDays <= 30) return 'within30';
  if (ageDays <= 60) return 'days31to60';
  if (ageDays <= 90) return 'days61to90';
  return 'over90';
}

/** 四桶金额（分）初始值 */
export function emptyAgingBucketAmounts(): Record<ReceivableAgingBucket, number> {
  return { within30: 0, days31to60: 0, days61to90: 0, over90: 0 };
}

export type AgingSummary = {
  /** 四桶未核销金额（分），之和 = receivableTotal */
  bucketAmounts: Record<ReceivableAgingBucket, number>;
  /** 账龄口径订单中最大 ageDays，无则 0 */
  oldestDays: number;
  /** 账龄口径订单数（unsettled>0 且 confirmed/paid/fulfilled） */
  orderCount: number;
};

/** 账龄汇总：只统计 unsettled>0 且 confirmed/paid/fulfilled 的订单 */
export function summarizeAging(
  orders: SalesOrder[],
  refundedByOrder: Map<string, number>,
  allocatedByOrder: Map<string, number>,
  today: string = todayInTimezone(),
): AgingSummary {
  const bucketAmounts = emptyAgingBucketAmounts();
  let oldestDays = 0;
  let orderCount = 0;
  for (const order of orders) {
    if (!RECEIVABLE_STATUSES.includes(order.status)) continue;
    const { unsettled } = receivableAmounts(order, refundedByOrder, allocatedByOrder);
    if (unsettled <= 0) continue;
    const age = calcAgeDays(order.createdAt, today);
    bucketAmounts[agingBucket(age)] += unsettled;
    if (age > oldestDays) oldestDays = age;
    orderCount += 1;
  }
  return { bucketAmounts, oldestDays, orderCount };
}

function yuan(amount: number): string {
  return `¥${(amount / 100).toFixed(2)}`;
}

/**
 * 建单额度校验：creditLimit 为 null（不限额）直接放行；
 * 已用 + 本单 > 额度时抛 409（等号放行），事务回滚释放本单库存占用。
 * 散客（无 customerId）由调用方跳过，不进此处。
 */
export function assertCreditLimit(
  customer: Pick<Customer, 'name' | 'creditLimit'>,
  usedAmount: number,
  newOrderAmount: number,
): void {
  if (customer.creditLimit === null) return;
  const limit = customer.creditLimit.amount;
  if (usedAmount + newOrderAmount <= limit) return;
  const over = usedAmount + newOrderAmount - limit;
  throw new DomainError(
    'CREDIT_LIMIT_EXCEEDED',
    `客户「${customer.name}」信用额度不足：额度 ${yuan(limit)}，已用 ${yuan(usedAmount)}，` +
      `本单 ${yuan(newOrderAmount)}，超出 ${yuan(over)}。请先收款核销或调高额度后再下单`,
    409,
  );
}
