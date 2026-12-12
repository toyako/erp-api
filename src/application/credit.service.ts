import { Injectable } from '@nestjs/common';
import type {
  AgingBuckets,
  Customer,
  CustomerCreditSummary,
  CustomerReceivableAgingRow,
  Money,
  PageQueryParams,
  SalesOrder,
} from '@erp/contracts';
import {
  agingBucket,
  calcAgeDays,
  CREDIT_USED_STATUSES,
  creditUsedAmount,
  isOverLimit,
  receivableTotalAmount,
  summarizeAging,
  type AgingSummary,
} from '../domain/credit';
import {
  allocatedByOrderMap,
  receivableAmounts,
  refundedAmountsByOrder,
} from '../domain/finance';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { todayInTimezone } from '../domain/timezone';

/**
 * 客户信用额度与应收账龄只读汇总：
 * 口径见 domain/credit.ts（已用含草稿、应收/账龄不含草稿、单订单 unsettled
 * 复用 finance.receivableAmounts）。聚合在内存里做，分页拉全量保证双适配器一致，
 * 与 DashboardService 同款做法。无 customerId 的散客订单不进任何客户汇总。
 */

function money(amount: number): Money {
  return { amount, currency: 'CNY' };
}

function toBuckets(summary: AgingSummary): AgingBuckets {
  return {
    within30: money(summary.bucketAmounts.within30),
    days31to60: money(summary.bucketAmounts.days31to60),
    days61to90: money(summary.bucketAmounts.days61to90),
    over90: money(summary.bucketAmounts.over90),
  };
}

@Injectable()
export class CreditService {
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

  private async loadFinance() {
    const [orders, allocations, rmas] = await Promise.all([
      this.collectAll((p) => this.db.listOrders(p)),
      this.collectAll((p) => this.db.listAllocations(p)),
      this.collectAll((p) => this.db.listRmas(p)),
    ]);
    return {
      orders,
      refundedByOrder: refundedAmountsByOrder(rmas),
      allocatedByOrder: allocatedByOrderMap(allocations, 'receipt'),
    };
  }

  private rowFor(
    customer: Customer,
    orders: SalesOrder[],
    refundedByOrder: Map<string, number>,
    allocatedByOrder: Map<string, number>,
    today: string,
  ): CustomerReceivableAgingRow {
    const used = creditUsedAmount(orders, refundedByOrder, allocatedByOrder);
    const receivable = receivableTotalAmount(orders, refundedByOrder, allocatedByOrder);
    const aging = summarizeAging(orders, refundedByOrder, allocatedByOrder, today);
    return {
      customerId: customer.id,
      customerCode: customer.code,
      customerName: customer.name,
      creditLimit: customer.creditLimit,
      creditUsed: money(used),
      overLimit: isOverLimit(customer, used),
      receivableTotal: money(receivable),
      oldestDays: aging.oldestDays,
      orderCount: aging.orderCount,
      buckets: toBuckets(aging),
    };
  }

  /**
   * 应收账龄按客户汇总：只列 receivableTotal>0 或 overLimit 的客户
   * （无应收且未超额度的客户不列，避免名单被无关客户淹没）；
   * 排序 receivableTotal 降序、customerCode 升序，再分页。
   */
  async listReceivableAging(
    params: PageQueryParams,
  ): Promise<Page<CustomerReceivableAgingRow>> {
    const [customers, finance] = await Promise.all([
      this.collectAll((p) => this.db.listCustomers(p)),
      this.loadFinance(),
    ]);
    const today = todayInTimezone();
    const ordersByCustomer = new Map<string, SalesOrder[]>();
    for (const order of finance.orders) {
      if (!order.customerId) continue;
      const list = ordersByCustomer.get(order.customerId) ?? [];
      list.push(order);
      ordersByCustomer.set(order.customerId, list);
    }
    const rows = customers
      .map((customer) =>
        this.rowFor(
          customer,
          ordersByCustomer.get(customer.id) ?? [],
          finance.refundedByOrder,
          finance.allocatedByOrder,
          today,
        ),
      )
      .filter((row) => row.receivableTotal.amount > 0 || row.overLimit)
      .sort(
        (a, b) =>
          b.receivableTotal.amount - a.receivableTotal.amount ||
          a.customerCode.localeCompare(b.customerCode),
      );
    const start = (params.page - 1) * params.pageSize;
    return {
      items: rows.slice(start, start + params.pageSize),
      total: rows.length,
      page: params.page,
      pageSize: params.pageSize,
    };
  }

  /**
   * 单客户信用汇总：客户不存在 404。orders 明细 = 占额度且 unsettled>0 的订单
   * （含草稿，看清 creditUsed 与 receivableTotal 差额来源），按 ageDays 降序
   * （同龄按 createdAt 降序）；buckets/oldestDays/receivableTotal 只计
   * confirmed/paid/fulfilled。creditAvailable 不限额时 null，否则 max(0, 额度−已用)。
   */
  async getCustomerCreditSummary(
    customerId: string,
  ): Promise<CustomerCreditSummary> {
    const customer = await this.db.findCustomer(customerId);
    if (!customer) throw new DomainError('NOT_FOUND', `客户 ${customerId} 不存在`, 404);
    const finance = await this.loadFinance();
    const orders = finance.orders.filter((o) => o.customerId === customer.id);
    const today = todayInTimezone();
    const row = this.rowFor(
      customer,
      orders,
      finance.refundedByOrder,
      finance.allocatedByOrder,
      today,
    );
    const detail = orders
      .filter((o) => CREDIT_USED_STATUSES.includes(o.status))
      .map((o) => {
        const { settled, unsettled } = receivableAmounts(
          o,
          finance.refundedByOrder,
          finance.allocatedByOrder,
        );
        const ageDays = calcAgeDays(o.createdAt, today);
        return {
          orderId: o.id,
          orderNo: o.orderNo,
          status: o.status,
          createdAt: o.createdAt,
          ageDays,
          total: o.total,
          settled: money(settled),
          unsettled: money(unsettled),
          bucket: agingBucket(ageDays),
        };
      })
      .filter((o) => o.unsettled.amount > 0)
      .sort(
        (a, b) => b.ageDays - a.ageDays || b.createdAt.localeCompare(a.createdAt),
      );
    return {
      customerId: customer.id,
      creditLimit: customer.creditLimit,
      creditUsed: row.creditUsed,
      creditAvailable:
        customer.creditLimit === null
          ? null
          : money(Math.max(0, customer.creditLimit.amount - row.creditUsed.amount)),
      receivableTotal: row.receivableTotal,
      overLimit: row.overLimit,
      oldestDays: row.oldestDays,
      buckets: row.buckets,
      orders: detail,
    };
  }
}
