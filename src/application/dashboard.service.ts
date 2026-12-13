import { Injectable } from '@nestjs/common';
import type {
  FinanceSummary,
  MovementListQuery,
  MovementRow,
  OverviewSummary,
  PageQueryParams,
  PayableRow,
  PurchaseOrder,
  PurchaseReport,
  RecentActivity,
  ReceivableRow,
  ReportRange,
  ReportSummary,
  SalesOrder,
  TodoItem,
  TodoListQuery,
} from '@erp/contracts';
import { DatabasePort, type Page } from '../domain/ports';
import {
  allocatedByOrderMap,
  receivableAmounts,
  refundedAmountsByOrder,
  VOUCHER_CUTOVER_ISO,
} from '../domain/finance';
import { creditUsedAmount, isOverLimit, receivableTotalAmount } from '../domain/credit';
import { compareFefoLotOrder, expiryOverviewOf, expiryStatus } from '../domain/expiry';
import { addDays, dateInTimezone, dayStartMsInTimezone, todayInTimezone } from '../domain/timezone';

/**
 * 仪表盘汇总服务：聚合页不再从列表接口拉全量后在前端聚合。
 * 聚合方法：用 Port 已有的分页 list 方法以 pageSize 200 循环拉取，直到
 * collected >= total 再聚合——永远不只取第 1 页；聚合在内存里做。
 * SQL 层 groupBy 是后续步骤，分页拉取保证双适配器行为一致。
 * 日期一律按租户时区（Asia/Shanghai）自然日计算，见 domain/timezone.ts；
 * 单据 createdAt 仍存 UTC ISO，只改汇总时“属于哪一天”的口径。
 */

const DAY_MS = 86400000;
const WARNING_QTY = 20;

function monthDayLabel(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${m}-${String(d).padStart(2, '0')}`;
}

/** 'YYYY-MM' 加减月数（纯日历运算） */
function addMonths(yearMonth: string, months: number): string {
  const total = Number(yearMonth.slice(0, 4)) * 12 + (Number(yearMonth.slice(5, 7)) - 1) + months;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}

type ReportWindow = {
  startMs: number;
  endMs: number;
  prevStartMs: number;
  prevEndMs: number;
  /** 区间天数（周转天数分母）：7d/30d/month 为原口径，12m 为近 12 个月实际天数 */
  days: number;
  buckets: { label: string; amount: number }[];
  /** 某单据时刻落入哪个桶（调用方保证已在区间内） */
  bucketIndex: (iso: string) => number;
};

/**
 * 报表区间窗口（销售/采购报表共用）：
 * - 7d/30d/month：原口径不变——近 N 天（month 为本月已过天数）、6 个等长桶、
 *   上一区间为紧邻的等长 N 天；
 * - 12m：近 12 个月按月桶（12 桶，label YYYY-MM，含当月，区间为 11 个月前 1 日
 *   至今天），上一区间为再往前 12 个月。
 * 日期一律按租户时区（Asia/Shanghai）自然日。
 */
function reportWindow(range: ReportRange, today: string): ReportWindow {
  const endMs = dayStartMsInTimezone(today) + DAY_MS - 1;
  if (range === '12m') {
    const firstMonth = addMonths(today.slice(0, 7), -11);
    const startMs = dayStartMsInTimezone(`${firstMonth}-01`);
    const prevStartMs = dayStartMsInTimezone(`${addMonths(firstMonth, -12)}-01`);
    const labels = Array.from({ length: 12 }, (_, i) => addMonths(firstMonth, i));
    const indexByMonth = new Map(labels.map((label, i) => [label, i]));
    const days = Math.round((dayStartMsInTimezone(today) - startMs) / DAY_MS) + 1;
    return {
      startMs,
      endMs,
      prevStartMs,
      prevEndMs: startMs - 1,
      days,
      buckets: labels.map((label) => ({ label, amount: 0 })),
      bucketIndex: (iso) => indexByMonth.get(dateInTimezone(iso).slice(0, 7)) ?? 0,
    };
  }
  // month 取本月已过天数（今日是几号），与原前端 rangeDays 口径一致
  const days = range === '30d' ? 30 : range === 'month' ? Number(today.slice(8, 10)) : 7;
  const startMs = dayStartMsInTimezone(addDays(today, -(days - 1)));
  const size = Math.ceil(days / 6);
  return {
    startMs,
    endMs,
    prevStartMs: startMs - days * DAY_MS,
    prevEndMs: startMs - 1,
    days,
    buckets: Array.from({ length: 6 }, (_, i) => ({
      label: monthDayLabel(addDays(today, -(days - 1) + i * size)),
      amount: 0,
    })),
    bucketIndex: (iso) =>
      Math.min(5, Math.floor((new Date(iso).getTime() - startMs) / (DAY_MS * size))),
  };
}

function paginate<T>(items: T[], params: PageQueryParams): Page<T> {
  const start = (params.page - 1) * params.pageSize;
  return {
    items: items.slice(start, start + params.pageSize),
    total: items.length,
    page: params.page,
    pageSize: params.pageSize,
  };
}

/** 应付行覆盖的采购单状态：草稿 / 已提交 / 已审核 / 部分入库 / 已入库（预付场景下已审核与部分入库也是应付） */
const PAYABLE_PURCHASE_STATUSES: readonly PurchaseOrder['status'][] = [
  'draft',
  'submitted',
  'approved',
  'partially_received',
  'received',
];

/**
 * 应付行金额：settled = 该单付款核销总额（上限订单总额），unsettled = 总额 − 已核销。
 * 已入库不再视为已付：settled 只按付款核销算。
 * 历史桥接（2026-12-07 之前无单据时代）：分界之前创建、且 received、
 * 且没有任何核销记录的采购单是单据化之前已入库的旧单（如 PO-20261129-0001），
 * 按旧口径 settled = 总额、unsettled = 0；分界之后创建的 received 采购单
 * 无核销时 settled = 0（入库不再自动视为已付）。
 */
function payableAmounts(
  order: PurchaseOrder,
  allocatedByOrder: Map<string, number>,
): { settled: number; unsettled: number } {
  const allocated = allocatedByOrder.get(order.id);
  if (order.status === 'received' && allocated === undefined && order.createdAt < VOUCHER_CUTOVER_ISO) {
    return { settled: order.total.amount, unsettled: 0 };
  }
  const settled = Math.min(allocated ?? 0, order.total.amount);
  return { settled, unsettled: order.total.amount - settled };
}

@Injectable()
export class DashboardService {
  constructor(private readonly db: DatabasePort) {}

  /** 分页循环拉全量：直到 collected >= total 或某页为空才停 */
  private async collectAll<T>(
    list: (params: PageQueryParams) => Promise<Page<T>>,
  ): Promise<T[]> {
    const all: T[] = [];
    let page = 1;
    for (;;) {
      const result = await list({ page, pageSize: 200 });
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }

  private async loadAll() {
    const [orders, lots, skus, purchaseOrders, suppliers, rmas, transfers, stocktakes, shipments, invoices, followups, customers, exchanges, receiptVouchers, paymentVouchers, allocations] = await Promise.all([
      this.collectAll((p) => this.db.listOrders(p)),
      this.collectAll((p) => this.db.listLots(p)),
      this.collectAll((p) => this.db.listSkus(p)),
      this.collectAll((p) => this.db.listPurchaseOrders(p)),
      this.collectAll((p) => this.db.listSuppliers(p)),
      this.collectAll((p) => this.db.listRmas(p)),
      this.collectAll((p) => this.db.listTransfers(p)),
      this.collectAll((p) => this.db.listStocktakes(p)),
      this.collectAll((p) => this.db.listShipments(p)),
      this.collectAll((p) => this.db.listInvoices(p)),
      this.collectAll((p) => this.db.listFollowups(p)),
      this.collectAll((p) => this.db.listCustomers(p)),
      this.collectAll((p) => this.db.listExchanges(p)),
      this.collectAll((p) => this.db.listReceiptVouchers(p)),
      this.collectAll((p) => this.db.listPaymentVouchers(p)),
      this.collectAll((p) => this.db.listAllocations(p)),
    ]);
    return { orders, lots, skus, purchaseOrders, suppliers, rmas, transfers, stocktakes, shipments, invoices, followups, customers, exchanges, receiptVouchers, paymentVouchers, allocations };
  }

  async getOverview(): Promise<OverviewSummary> {
    const { orders, lots, skus, customers, rmas, allocations } = await this.loadAll();
    const vouchers = await this.collectAll((p) => this.db.listVouchers(p));
    const skuById = new Map(skus.map((s) => [s.id, s]));

    const statusMap = new Map<string, number>();
    let salesAmount = 0;
    let fulfilledCount = 0;
    for (const o of orders) {
      statusMap.set(o.status, (statusMap.get(o.status) ?? 0) + 1);
      if (o.status === 'fulfilled') fulfilledCount += 1;
      // 已取消的单不是销售额：与 getReport 口径一致（报表侧一直排除 cancelled）
      if (o.status === 'cancelled') continue;
      salesAmount += o.total.amount;
    }

    const today = todayInTimezone();
    const trend7 = Array.from({ length: 7 }, (_, i) => {
      const date = addDays(today, i - 6);
      const amount = orders
        .filter((o) => o.status !== 'cancelled' && dateInTimezone(o.createdAt) === date)
        .reduce((n, o) => n + o.total.amount, 0);
      return { date, amount };
    });

    const trend30 = Array.from({ length: 30 }, (_, i) => {
      const date = addDays(today, i - 29);
      const amount = orders
        .filter((o) => o.status !== 'cancelled' && dateInTimezone(o.createdAt) === date)
        .reduce((n, o) => n + o.total.amount, 0);
      return { date, amount };
    });

    const qtyBySku = new Map<string, number>();
    for (const o of orders) {
      if (o.status === 'cancelled') continue;
      for (const line of o.lines) {
        qtyBySku.set(line.skuId, (qtyBySku.get(line.skuId) ?? 0) + line.quantity);
      }
    }
    const ranking = [...qtyBySku.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([skuId, qty]) => {
        const sku = skuById.get(skuId);
        return { skuId, code: sku ? sku.code : skuId.slice(0, 8), spec: sku ? sku.spec : '', qty };
      });

    const lowStock = [...lots]
      .sort((a, b) => a.availableQty - b.availableQty)
      .slice(0, 4)
      .map((lot) => ({
        batchCode: lot.batchCode,
        skuCode: skuById.get(lot.skuId)?.code ?? '—',
        availableQty: lot.availableQty,
        reservedQty: lot.reservedQty,
        totalQty: lot.totalQty,
      }));

    const firstSku = [...skus].sort((a, b) => a.code.localeCompare(b.code))[0];

    // 卖点卡：账龄与 CreditService.listReceivableAging 同口径（只列有应收或超额度的客户），
    // 卡片总额 = 账龄页各行 receivableTotal 之和，点进去对得上
    const refundedByOrder = refundedAmountsByOrder(rmas);
    const allocatedByOrder = allocatedByOrderMap(allocations, 'receipt');
    const ordersByCustomer = new Map<string, SalesOrder[]>();
    for (const order of orders) {
      if (!order.customerId) continue;
      const list = ordersByCustomer.get(order.customerId) ?? [];
      list.push(order);
      ordersByCustomer.set(order.customerId, list);
    }
    let receivableAgingTotal = 0;
    let agingCustomerCount = 0;
    for (const customer of customers) {
      const mine = ordersByCustomer.get(customer.id) ?? [];
      const receivable = receivableTotalAmount(mine, refundedByOrder, allocatedByOrder);
      const used = creditUsedAmount(mine, refundedByOrder, allocatedByOrder);
      if (receivable > 0 || isOverLimit(customer, used)) {
        receivableAgingTotal += receivable;
        agingCustomerCount += 1;
      }
    }
    // 效期与报表 expiryOverview 同口径；自动凭证只计本月业务生成（手工 / 红冲不算）
    const expiry = expiryOverviewOf(lots, today);
    const thisMonth = today.slice(0, 7);
    const autoVouchersThisMonth = vouchers.filter(
      (v) =>
        v.voucherDate.startsWith(thisMonth) &&
        v.sourceType !== 'manual' &&
        v.sourceType !== 'reversal' &&
        v.status !== 'voided',
    ).length;

    return {
      salesAmount,
      orderCount: orders.length,
      fulfilledCount,
      availableStock: lots.reduce((n, l) => n + l.availableQty, 0),
      reservedStock: lots.reduce((n, l) => n + l.reservedQty, 0),
      warningCount: lots.filter((l) => l.availableQty < WARNING_QTY).length,
      statusDist: [...statusMap.entries()].map(([status, count]) => ({ status: status as SalesOrder['status'], count })),
      trend7,
      trend30,
      ranking,
      lowStock,
      firstSku: firstSku ? { id: firstSku.id, code: firstSku.code } : null,
      receivableAgingTotal,
      agingCustomerCount,
      expiringLotCount: expiry.expiringLots,
      expiredLotCount: expiry.expiredLots,
      autoVouchersThisMonth,
    };
  }

  async getReport(range: ReportRange): Promise<ReportSummary> {
    const { orders, lots, skus, customers } = await this.loadAll();
    const skuById = new Map(skus.map((s) => [s.id, s]));
    const customerById = new Map(customers.map((c) => [c.id, c]));

    const today = todayInTimezone();
    const { startMs, endMs, prevStartMs, prevEndMs, days, buckets, bucketIndex } =
      reportWindow(range, today);
    const inRange = (iso: string, s: number, e: number) => {
      const t = new Date(iso).getTime();
      return t >= s && t <= e;
    };
    const curOrders = orders.filter((o) => o.status !== 'cancelled' && inRange(o.createdAt, startMs, endMs));
    const prevOrders = orders.filter((o) => o.status !== 'cancelled' && inRange(o.createdAt, prevStartMs, prevEndMs));

    for (const o of curOrders) {
      const bucket = buckets[bucketIndex(o.createdAt)];
      if (bucket) bucket.amount += o.total.amount;
    }

    const cur = new Map<string, { qty: number; amount: number }>();
    const prev = new Map<string, number>();
    for (const o of curOrders) {
      for (const line of o.lines) {
        const e = cur.get(line.skuId) ?? { qty: 0, amount: 0 };
        e.qty += line.quantity;
        e.amount += line.unitPrice.amount * line.quantity;
        cur.set(line.skuId, e);
      }
    }
    for (const o of prevOrders) {
      for (const line of o.lines) prev.set(line.skuId, (prev.get(line.skuId) ?? 0) + line.quantity);
    }
    const ranking = [...cur.entries()]
      .sort((a, b) => b[1].amount - a[1].amount)
      .map(([skuId, v]) => {
        const sku = skuById.get(skuId);
        const p = prev.get(skuId) ?? 0;
        return {
          skuId,
          code: sku ? sku.code : skuId.slice(0, 8),
          spec: sku ? sku.spec : '',
          qty: v.qty,
          amount: v.amount,
          change: p === 0 ? null : Math.round(((v.qty - p) / p) * 1000) / 10,
        };
      });

    const sold = new Map<string, number>();
    for (const o of curOrders) {
      for (const line of o.lines) sold.set(line.skuId, (sold.get(line.skuId) ?? 0) + line.quantity);
    }
    const turnover = skus
      .map((sku) => {
        const stock = lots
          .filter((l) => l.skuId === sku.id)
          .reduce((n, l) => n + l.availableQty + l.reservedQty, 0);
        const qty = sold.get(sku.id) ?? 0;
        const daily = qty / days;
        return {
          name: `${sku.code} · ${sku.spec}`,
          stock,
          days: daily > 0 ? Math.round((stock / daily) * 10) / 10 : null,
        };
      })
      .map((r, _, rows) => {
        const max = Math.max(...rows.map((x) => x.days ?? 0), 1);
        return { ...r, pct: r.days === null ? 0 : Math.round((r.days / max) * 100) };
      })
      .sort((a, b) => (a.days ?? 9999) - (b.days ?? 9999));

    const soldSet = new Set(sold.keys());
    const slow = skus
      .filter((s) => !soldSet.has(s.id))
      .map((s) => ({
        name: `${s.code} · ${s.spec}`,
        stock: lots.filter((l) => l.skuId === s.id).reduce((n, l) => n + l.availableQty, 0),
      }));

    // 毛利：按订单行算（销售额 = 行单价×数量，成本 = SKU 成本价×数量）；未维护成本价的 SKU
    // 行 gross/marginRate 为 null，汇总只计已维护成本的 SKU（全部未维护时汇总为 null）
    const grossBySku = new Map<string, { qty: number; amount: number; cost: number | null }>();
    for (const o of curOrders) {
      for (const line of o.lines) {
        const sku = skuById.get(line.skuId);
        const e = grossBySku.get(line.skuId) ?? { qty: 0, amount: 0, cost: null };
        e.qty += line.quantity;
        e.amount += line.unitPrice.amount * line.quantity;
        if (sku?.cost) e.cost = (e.cost ?? 0) + sku.cost.amount * line.quantity;
        grossBySku.set(line.skuId, e);
      }
    }
    const grossRows = [...grossBySku.entries()]
      .map(([skuId, v]) => {
        const sku = skuById.get(skuId);
        const hasCost = v.cost !== null;
        return {
          skuId,
          code: sku ? sku.code : skuId.slice(0, 8),
          spec: sku ? sku.spec : '',
          qty: v.qty,
          amount: v.amount,
          cost: hasCost ? v.cost : null,
          gross: hasCost ? v.amount - (v.cost as number) : null,
          marginRate: hasCost && v.amount > 0 ? Math.round(((v.amount - (v.cost as number)) / v.amount) * 1000) / 10 : null,
        };
      })
      .sort((a, b) => b.amount - a.amount);
    const grossCounted = grossRows.filter((r) => r.cost !== null);
    // 汇总只计已维护成本的 SKU：totalAmount 也只取这些行的销售额，否则未维护成本的销售额会被当成纯毛利
    const grossTotalAmount = grossCounted.reduce((n, r) => n + r.amount, 0);
    const grossTotalCost = grossCounted.reduce((n, r) => n + (r.cost as number), 0);
    const gross = {
      totalAmount: grossTotalAmount,
      totalCost: grossTotalCost,
      totalGross: grossCounted.length > 0 ? grossTotalAmount - grossTotalCost : null,
      marginRate:
        grossCounted.length > 0 && grossTotalAmount > 0
          ? Math.round(((grossTotalAmount - grossTotalCost) / grossTotalAmount) * 1000) / 10
          : null,
      rows: grossRows,
    };

    // 客户销售排行：与 SKU ranking 同口径（区间内非 cancelled 订单），按订单总额聚合，
    // amount 降序取 10（同额按 customerId 固定次序）；change 为金额相对上一等长区间
    // 的变化百分比（1 位小数，上一区间为 0 时 null）。散客单（无 customerId）不归属客户、不进排行。
    const curByCustomer = new Map<string, { orderCount: number; qty: number; amount: number }>();
    for (const o of curOrders) {
      if (!o.customerId) continue;
      const e = curByCustomer.get(o.customerId) ?? { orderCount: 0, qty: 0, amount: 0 };
      e.orderCount += 1;
      e.qty += o.lines.reduce((n, line) => n + line.quantity, 0);
      e.amount += o.total.amount;
      curByCustomer.set(o.customerId, e);
    }
    const prevAmountByCustomer = new Map<string, number>();
    for (const o of prevOrders) {
      if (!o.customerId) continue;
      prevAmountByCustomer.set(
        o.customerId,
        (prevAmountByCustomer.get(o.customerId) ?? 0) + o.total.amount,
      );
    }
    const customerRanking = [...curByCustomer.entries()]
      .sort((a, b) => b[1].amount - a[1].amount || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, 10)
      .map(([customerId, v]) => {
        const p = prevAmountByCustomer.get(customerId) ?? 0;
        return {
          customerId,
          name: customerById.get(customerId)?.name ?? customerId.slice(0, 8),
          orderCount: v.orderCount,
          qty: v.qty,
          amount: v.amount,
          change: p === 0 ? null : Math.round(((v.amount - p) / p) * 1000) / 10,
        };
      });

    // 效期库存概览：当前全部批次快照，不随报表区间变化（口径见 domain/expiry.ts）
    const expiryOverview = expiryOverviewOf(lots, today);

    return { range, buckets, ranking, turnover, slow, gross, customerRanking, expiryOverview };
  }

  /** 采购报表：按采购单创建时间分桶（与 getReport 同口径）；供应商排行按采购金额降序 */
  async getPurchaseReport(range: ReportRange): Promise<PurchaseReport> {
    const { purchaseOrders, suppliers } = await this.loadAll();
    const supplierById = new Map(suppliers.map((s) => [s.id, s]));

    const today = todayInTimezone();
    const { startMs, endMs, buckets, bucketIndex } = reportWindow(range, today);
    const inRange = (iso: string) => {
      const t = new Date(iso).getTime();
      return t >= startMs && t <= endMs;
    };
    const curPos = purchaseOrders.filter((p) => p.status !== 'cancelled' && inRange(p.createdAt));

    for (const p of curPos) {
      const bucket = buckets[bucketIndex(p.createdAt)];
      if (bucket) bucket.amount += p.total.amount;
    }

    const bySupplier = new Map<string, { amount: number; count: number }>();
    for (const p of curPos) {
      const e = bySupplier.get(p.supplierId) ?? { amount: 0, count: 0 };
      e.amount += p.total.amount;
      e.count += 1;
      bySupplier.set(p.supplierId, e);
    }
    const supplierRanking = [...bySupplier.entries()]
      .map(([supplierId, v]) => {
        const s = supplierById.get(supplierId);
        return { supplierId, name: s ? s.name : supplierId.slice(0, 8), amount: v.amount, count: v.count };
      })
      .sort((a, b) => b.amount - a.amount);

    const statusCounts = (['draft', 'submitted', 'approved', 'partially_received', 'received', 'rejected', 'cancelled'] as const).map((status) => {
      const list = curPos.filter((p) => p.status === status);
      return { status, count: list.length, amount: list.reduce((n, p) => n + p.total.amount, 0) };
    });

    const totalAmount = curPos.reduce((n, p) => n + p.total.amount, 0);
    const receivedAmount = curPos.filter((p) => p.status === 'received').reduce((n, p) => n + p.total.amount, 0);
    const receivedRate = totalAmount > 0 ? Math.round((receivedAmount / totalAmount) * 1000) / 10 : null;

    return { range, buckets, supplierRanking, statusCounts, receivedRate };
  }

  /** 待办派生：订单按状态一条、退货待审核一条、调拨按状态三条（待提交/待审核/待完成）、盘点待确认一条、采购单按状态两条（待审核/待入库）、发货单按状态三条（待拣货/待打包/待发货）、发票待开具一条、跟进到期一条、可用量 < 20 的批次一条预警、临期/过期且有库存的批次一条效期提醒（逐批一条，分页兜底条数）；先过滤再分页 */
  async listTodos(query: TodoListQuery): Promise<Page<TodoItem>> {
    const { orders, lots, rmas, transfers, stocktakes, purchaseOrders, shipments, invoices, followups, customers, exchanges } = await this.loadAll();
    const customerById = new Map(customers.map((c) => [c.id, c]));
    const items: TodoItem[] = [];
    for (const o of orders) {
      if (o.status === 'paid') {
        items.push({ id: `ship-${o.id}`, type: 'order', typeLabel: '订单', cls: 'blue', title: '销售订单待发货', refNo: o.orderNo, actor: '系统', time: o.createdAt, done: false, action: '去发货', to: '/erp/sales/orders' });
      } else if (o.status === 'confirmed') {
        items.push({ id: `pay-${o.id}`, type: 'order', typeLabel: '订单', cls: 'orange', title: '销售订单待收款', refNo: o.orderNo, actor: '系统', time: o.createdAt, done: false, action: '去收款', to: '/erp/sales/orders' });
      } else if (o.status === 'draft') {
        items.push({ id: `confirm-${o.id}`, type: 'order', typeLabel: '订单', cls: 'orange', title: '销售订单待确认', refNo: o.orderNo, actor: '系统', time: o.createdAt, done: false, action: '去确认', to: '/erp/sales/orders' });
      } else if (o.status === 'fulfilled') {
        // 已完成 / 已取消沿用原前端口径：type 为 notice（过滤器“通知”下可见）
        items.push({ id: `done-${o.id}`, type: 'notice', typeLabel: '通知', cls: 'green', title: '销售订单已完成', refNo: o.orderNo, actor: '系统', time: o.createdAt, done: true, action: '查看', to: '/erp/sales/orders' });
      } else if (o.status === 'cancelled') {
        items.push({ id: `cancel-${o.id}`, type: 'notice', typeLabel: '通知', cls: 'gray', title: '销售订单已取消', refNo: o.orderNo, actor: '系统', time: o.createdAt, done: true, action: '查看', to: '/erp/sales/orders' });
      }
    }
    for (const lot of lots) {
      if (lot.availableQty < WARNING_QTY) {
        items.push({ id: `warn-${lot.id}`, type: 'warning', typeLabel: '预警', cls: 'red', title: `${lot.batchCode} 库存低于安全线`, refNo: lot.batchCode, actor: '系统', time: '', done: false, action: '查看批次', to: '/erp/stock/lots' });
      }
    }
    // 效期提醒：过期/临期且 totalQty > 0 的批次逐批一条（到期早的在前，FEFO 序）；
    // 已占用后过期的批次文案带占用量，占用不自动释放、靠此提醒暴露。
    const today = todayInTimezone();
    for (const lot of [...lots].sort(compareFefoLotOrder)) {
      if (lot.totalQty <= 0) continue;
      const status = expiryStatus(lot.expiryDate, today);
      if (status !== 'expired' && status !== 'expiring') continue;
      const reserved = lot.reservedQty > 0 ? `，其中占用 ${lot.reservedQty} 件` : '';
      items.push({
        id: `expiry-${lot.id}`,
        type: 'expiry',
        typeLabel: '效期',
        cls: status === 'expired' ? 'red' : 'orange',
        title: `${lot.batchCode} ${status === 'expired' ? '已过期' : '临期'}（到期 ${lot.expiryDate}，库存 ${lot.totalQty} 件${reserved}）`,
        refNo: lot.batchCode,
        actor: '系统',
        time: '',
        done: false,
        action: '查看批次',
        to: '/erp/stock/lots',
      });
    }
    for (const r of rmas) {
      if (r.status === 'requested') {
        items.push({ id: `rma-${r.id}`, type: 'rma', typeLabel: '退货', cls: 'orange', title: '退货待审核', refNo: r.rmaNo, actor: '系统', time: r.createdAt, done: false, action: '去审核', to: '/erp/sales/rma' });
      }
    }
    for (const e of exchanges) {
      if (e.status === 'requested') {
        items.push({ id: `exc-${e.id}`, type: 'exchange', typeLabel: '换货', cls: 'orange', title: '换货待审核', refNo: e.exchangeNo, actor: '系统', time: e.createdAt, done: false, action: '去审核', to: '/erp/sales/exchanges' });
      } else if (e.status === 'approved') {
        items.push({ id: `exc-${e.id}`, type: 'exchange', typeLabel: '换货', cls: 'blue', title: '换货待收货', refNo: e.exchangeNo, actor: '系统', time: e.createdAt, done: false, action: '去收货', to: '/erp/sales/exchanges' });
      } else if (e.status === 'received') {
        items.push({ id: `exc-${e.id}`, type: 'exchange', typeLabel: '换货', cls: 'blue', title: '换货待发货', refNo: e.exchangeNo, actor: '系统', time: e.createdAt, done: false, action: '去发货', to: '/erp/sales/exchanges' });
      }
    }
    for (const t of transfers) {
      if (t.status === 'draft') {
        items.push({ id: `trf-${t.id}`, type: 'transfer', typeLabel: '调拨', cls: 'blue', title: '调拨待提交', refNo: t.transferNo, actor: '系统', time: t.createdAt, done: false, action: '去提交', to: '/erp/stock/transfer' });
      } else if (t.status === 'submitted') {
        items.push({ id: `trf-${t.id}`, type: 'transfer', typeLabel: '调拨', cls: 'orange', title: '调拨待审核', refNo: t.transferNo, actor: '系统', time: t.createdAt, done: false, action: '去审核', to: '/erp/stock/transfer' });
      } else if (t.status === 'approved') {
        items.push({ id: `trf-${t.id}`, type: 'transfer', typeLabel: '调拨', cls: 'blue', title: '调拨待完成', refNo: t.transferNo, actor: '系统', time: t.createdAt, done: false, action: '去完成', to: '/erp/stock/transfer' });
      }
    }
    for (const s of stocktakes) {
      if (s.status === 'draft') {
        items.push({ id: `stk-${s.id}`, type: 'stocktake', typeLabel: '盘点', cls: 'orange', title: '盘点待确认', refNo: s.stocktakeNo, actor: '系统', time: s.createdAt, done: false, action: '去确认', to: '/erp/stock/transfer' });
      }
    }
    for (const s of shipments) {
      if (s.status === 'draft') {
        items.push({ id: `ship-pick-${s.id}`, type: 'shipment', typeLabel: '发货', cls: 'orange', title: '发货单待拣货', refNo: s.shipmentNo, actor: '系统', time: s.createdAt, done: false, action: '去拣货', to: '/erp/sales/shipments' });
      } else if (s.status === 'picking') {
        items.push({ id: `ship-pack-${s.id}`, type: 'shipment', typeLabel: '发货', cls: 'blue', title: '发货单待打包', refNo: s.shipmentNo, actor: '系统', time: s.createdAt, done: false, action: '去打包', to: '/erp/sales/shipments' });
      } else if (s.status === 'packed') {
        items.push({ id: `ship-send-${s.id}`, type: 'shipment', typeLabel: '发货', cls: 'blue', title: '发货单待发货', refNo: s.shipmentNo, actor: '系统', time: s.createdAt, done: false, action: '去发货', to: '/erp/sales/shipments' });
      }
    }
    for (const v of invoices) {
      if (v.status === 'draft') {
        items.push({ id: `inv-${v.id}`, type: 'invoice', typeLabel: '发票', cls: 'orange', title: '发票待开具', refNo: v.invoiceNo, actor: '系统', time: v.createdAt, done: false, action: '去开票', to: '/erp/finance/invoices' });
      }
    }
    for (const p of purchaseOrders) {
      if (p.status === 'submitted') {
        items.push({ id: `po-review-${p.id}`, type: 'purchase', typeLabel: '采购', cls: 'orange', title: '采购单待审核', refNo: p.orderNo, actor: '系统', time: p.createdAt, done: false, action: '去审核', to: '/erp/purchase/orders' });
      } else if (p.status === 'approved' || p.status === 'partially_received') {
        items.push({ id: `po-${p.id}`, type: 'purchase', typeLabel: '采购', cls: 'orange', title: p.status === 'partially_received' ? '采购单待入库（部分已收）' : '采购单待入库', refNo: p.orderNo, actor: '系统', time: p.createdAt, done: false, action: '去入库', to: '/erp/purchase/orders' });
      }
    }
    const now = new Date().toISOString();
    for (const f of followups) {
      if (!f.done && f.nextAt && f.nextAt <= now) {
        items.push({ id: `follow-${f.id}`, type: 'followup', typeLabel: '跟进', cls: 'orange', title: `客户跟进到期：${f.content.slice(0, 20)}`, refNo: customerById.get(f.customerId)?.code ?? f.customerId.slice(0, 8), actor: '系统', time: f.nextAt, done: false, action: '去跟进', to: '/erp/finance/customers' });
      }
    }
    items.sort((a, b) => Number(a.done) - Number(b.done) || b.time.localeCompare(a.time));
    const kw = query.keyword?.trim().toLowerCase() ?? '';
    const filtered = items.filter((i) => {
      if (query.type && i.type !== query.type) return false;
      if (query.status === 'pending' && i.done) return false;
      if (query.status === 'done' && !i.done) return false;
      if (kw && !`${i.title} ${i.refNo}`.toLowerCase().includes(kw)) return false;
      return true;
    });
    return paginate(filtered, query);
  }

  /**
   * 财务四数（收付款单据化后口径）：
   * - receivable：已确认订单的未收部分之和（部分收款后只剩未收的部分，不再是全额）；
   * - payable：草稿 / 已提交 / 已审核 / 部分入库 / 已入库采购单的未付部分之和；
   * - receivedThisMonth：本月确认的收款单总额 − 本月已退款 RMA 的退款金额之和（按 RMA createdAt 所在月），floor 0；
   * - paidThisMonth：本月确认的付款单总额。
   * 月份一律按租户时区（Asia/Shanghai）自然日算，确认时间以单据 confirmedAt 为准。
   */
  async getFinanceSummary(): Promise<FinanceSummary> {
    const { orders, purchaseOrders, rmas, receiptVouchers, paymentVouchers, allocations } = await this.loadAll();
    const ym = todayInTimezone().slice(0, 7);
    const refundedByOrder = refundedAmountsByOrder(rmas);
    const receiptAllocated = allocatedByOrderMap(allocations, 'receipt');
    const paymentAllocated = allocatedByOrderMap(allocations, 'payment');
    return {
      receivable: orders
        .filter((o) => o.status === 'confirmed')
        .reduce((n, o) => n + receivableAmounts(o, refundedByOrder, receiptAllocated).unsettled, 0),
      payable: purchaseOrders
        .filter((o) => PAYABLE_PURCHASE_STATUSES.includes(o.status))
        .reduce((n, o) => n + payableAmounts(o, paymentAllocated).unsettled, 0),
      receivedThisMonth: Math.max(
        0,
        receiptVouchers
          .filter((v) => v.status === 'confirmed' && v.confirmedAt && dateInTimezone(v.confirmedAt).slice(0, 7) === ym)
          .reduce((n, v) => n + v.amount.amount, 0)
        - rmas
          .filter((r) => r.status === 'refunded' && dateInTimezone(r.createdAt).slice(0, 7) === ym)
          .reduce((n, r) => n + r.refundAmount.amount, 0),
      ),
      paidThisMonth: paymentVouchers
        .filter((v) => v.status === 'confirmed' && v.confirmedAt && dateInTimezone(v.confirmedAt).slice(0, 7) === ym)
        .reduce((n, v) => n + v.amount.amount, 0),
    };
  }

  async listReceivables(params: PageQueryParams): Promise<Page<ReceivableRow>> {
    const { orders, rmas, allocations } = await this.loadAll();
    const refundedByOrder = refundedAmountsByOrder(rmas);
    const allocatedByOrder = allocatedByOrderMap(allocations, 'receipt');
    const rows = orders
      .filter((o) => o.status === 'confirmed' || o.status === 'paid' || o.status === 'fulfilled')
      .map((o) => {
        const { settled, unsettled } = receivableAmounts(o, refundedByOrder, allocatedByOrder);
        return {
          id: o.id,
          orderNo: o.orderNo,
          status: o.status,
          amount: o.total.amount,
          currency: o.total.currency,
          settled,
          unsettled,
          refunded: refundedByOrder.get(o.id) ?? 0,
          createdAt: o.createdAt,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return paginate(rows, params);
  }

  /**
   * 应付明细：行 = 草稿 / 已提交 / 已审核 / 部分入库 / 已入库的采购订单；
   * settled 只按付款核销算——已入库不再视为已付（无核销的已入库旧单走桥接口径，见 payableAmounts）。
   */
  async listPayables(params: PageQueryParams): Promise<Page<PayableRow>> {
    const { purchaseOrders, allocations } = await this.loadAll();
    const allocatedByOrder = allocatedByOrderMap(allocations, 'payment');
    const rows = purchaseOrders
      .filter((o) => PAYABLE_PURCHASE_STATUSES.includes(o.status))
      .map((o) => {
        const { settled, unsettled } = payableAmounts(o, allocatedByOrder);
        return {
          id: o.id,
          orderNo: o.orderNo,
          status: o.status,
          amount: o.total.amount,
          currency: o.total.currency,
          settled,
          unsettled,
          createdAt: o.createdAt,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return paginate(rows, params);
  }

  async getRecentActivity(): Promise<RecentActivity> {
    const { orders } = await this.loadAll();
    return [...orders]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 5)
      .map((o) => ({
        text: `创建销售订单 ${o.orderNo}`,
        meta: `系统 · ${dateInTimezone(o.createdAt)}`,
        time: o.createdAt,
      }));
  }

  /** 库存流水派生：fulfilled 为销售出库，draft/confirmed/paid 为库存占用，cancelled 跳过；已收货的退货为退货入库；已完成的调拨为出库+入库两条；已确认且差异非零的盘点为一条调整 */
  async listMovements(query: MovementListQuery): Promise<Page<MovementRow>> {
    const { orders, lots, skus, rmas, transfers, stocktakes } = await this.loadAll();
    const skuById = new Map(skus.map((s) => [s.id, s]));
    const lotById = new Map(lots.map((l) => [l.id, l]));
    const firstBatchBySku = new Map<string, string>();
    for (const lot of [...lots].sort((a, b) => a.batchCode.localeCompare(b.batchCode))) {
      if (!firstBatchBySku.has(lot.skuId)) firstBatchBySku.set(lot.skuId, lot.batchCode);
    }
    const rows: MovementRow[] = [];
    for (const o of orders) {
      for (const line of o.lines) {
        const batch = firstBatchBySku.get(line.skuId) ?? '—';
        const sku = skuById.get(line.skuId);
        const skuName = sku ? `${sku.code} · ${sku.spec}` : line.skuId.slice(0, 8);
        if (o.status === 'fulfilled') {
          rows.push({ id: `out-${o.id}-${line.id}`, type: 'outbound', typeLabel: '销售出库', cls: 'blue', batch, skuId: line.skuId, skuName, delta: -line.quantity, refNo: o.orderNo, actor: '系统（自动）', time: o.createdAt });
        } else if (o.status === 'draft' || o.status === 'confirmed' || o.status === 'paid') {
          rows.push({ id: `res-${o.id}-${line.id}`, type: 'reserve', typeLabel: '库存占用', cls: 'orange', batch, skuId: line.skuId, skuName, delta: line.quantity, refNo: o.orderNo, actor: '系统（自动）', time: o.createdAt });
        }
      }
    }
    for (const r of rmas) {
      if (!r.receivedAt) continue;
      const batch = firstBatchBySku.get(r.skuId) ?? '—';
      const sku = skuById.get(r.skuId);
      const skuName = sku ? `${sku.code} · ${sku.spec}` : r.skuId.slice(0, 8);
      rows.push({ id: `in-${r.id}`, type: 'inbound', typeLabel: '退货入库', cls: 'green', batch, skuId: r.skuId, skuName, delta: r.quantity, refNo: r.rmaNo, actor: '系统（自动）', time: r.receivedAt });
    }
    for (const t of transfers) {
      if (t.status !== 'completed' || !t.completedAt) continue;
      const batch = t.batchCode ?? firstBatchBySku.get(t.skuId) ?? '—';
      const sku = skuById.get(t.skuId);
      const skuName = sku ? `${sku.code} · ${sku.spec}` : t.skuId.slice(0, 8);
      rows.push({ id: `trf-out-${t.id}`, type: 'transfer', typeLabel: '调拨出库', cls: 'blue', batch, skuId: t.skuId, skuName, delta: -t.quantity, refNo: t.transferNo, actor: '系统（自动）', time: t.completedAt });
      rows.push({ id: `trf-in-${t.id}`, type: 'transfer', typeLabel: '调拨入库', cls: 'green', batch, skuId: t.skuId, skuName, delta: t.quantity, refNo: t.transferNo, actor: '系统（自动）', time: t.completedAt });
    }
    for (const s of stocktakes) {
      if (s.status !== 'confirmed' || !s.confirmedAt || s.difference === 0) continue;
      const batch = lotById.get(s.lotId)?.batchCode ?? '—';
      const sku = skuById.get(s.skuId);
      const skuName = sku ? `${sku.code} · ${sku.spec}` : s.skuId.slice(0, 8);
      rows.push({ id: `stk-${s.id}`, type: 'adjust', typeLabel: '盘点调整', cls: s.difference > 0 ? 'green' : 'red', batch, skuId: s.skuId, skuName, delta: s.difference, refNo: s.stocktakeNo, actor: '系统（自动）', time: s.confirmedAt });
    }
    rows.sort((a, b) => b.time.localeCompare(a.time));
    const kw = query.keyword?.trim().toLowerCase() ?? '';
    const filtered = rows.filter((r) => {
      if (query.type && r.type !== query.type) return false;
      if (kw && !`${r.batch} ${r.refNo}`.toLowerCase().includes(kw)) return false;
      return true;
    });
    return paginate(filtered, query);
  }
}
