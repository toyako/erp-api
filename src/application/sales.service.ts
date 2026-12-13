import { Injectable } from '@nestjs/common';
import { addMoney, multiplyMoney, zeroMoney } from '../domain/money';
import { randomUUID } from 'node:crypto';
import type {
  CreateOrderRequest,
  Customer,
  OrderLine,
  PageQueryParams,
  SalesOrder,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { assertCreditLimit, creditUsedAmount } from '../domain/credit';
import { allocatedByOrderMap, refundedAmountsByOrder } from '../domain/finance';
import { nextDocNo } from '../domain/doc-no';
import { allocatableLots } from '../domain/expiry';
import { deductReservedForOrder } from '../domain/fulfill';
import { releaseReservationsForOrder } from '../domain/reservations';
import { resolveUnitPrice } from '../domain/pricing';
import { assertTransition } from '../domain/order-state';
import { AccountingService } from './accounting.service';
import { ApprovalService, type ApprovalActor } from './approval.service';

export const TENANT_ID = '00000000-0000-4000-8000-000000000001';

/**
 * 占用记录 createdAt 进程内单调递增（毫秒）：列表按 createdAt 升序即占用顺序、
 * 盘点后建先释（LIFO）靠它判定，同一毫秒连建多单/多批也不能靠随机 UUID 次序。
 */
let lastReservationCreatedMs = 0;
function nextReservationCreatedAt(): string {
  lastReservationCreatedMs = Math.max(Date.now(), lastReservationCreatedMs + 1);
  return new Date(lastReservationCreatedMs).toISOString();
}

@Injectable()
export class SalesService {
  private readonly approvals: ApprovalService;
  private readonly ledger: AccountingService;

  constructor(private readonly db: DatabasePort) {
    this.approvals = new ApprovalService(db);
    this.ledger = new AccountingService(db);
  }

  listOrders(params: PageQueryParams) {
    return this.db.listOrders(params);
  }

  /** 金额只由服务端按价格表计算，请求体不含任何金额字段；customerId 传了则校验客户存在 */
  async createOrder(input: CreateOrderRequest): Promise<SalesOrder> {
    return this.db.runInTransaction((tx) => this.createOrderInTransaction(tx, input));
  }

  /**
   * 建单事务核：客户校验、逐行定价、库存检查与占用、信用额度校验、建单。
   * 报价转单复用同一核，与报价置确认同处一个事务内（见 QuotationService.convertQuotation），
   * 额度校验随之自动生效。
   */
  async createOrderInTransaction(tx: DatabasePort, input: CreateOrderRequest): Promise<SalesOrder> {
    let customer: Customer | undefined;
    let customerId: string | undefined;
    if (input.customerId) {
      const found = await tx.findCustomer(input.customerId);
      if (!found) throw new DomainError('NOT_FOUND', `客户 ${input.customerId} 不存在`, 404);
      customer = found;
      customerId = found.id;
    }

    const lines: OrderLine[] = [];
    let total = zeroMoney();

    // 订单 id / 单号先定：占用明细要带 orderId / orderNo 逐批落记录
    const orderId = randomUUID();
    const orderNo = await nextDocNo('SO', (p) => tx.listOrders(p), (o) => o.orderNo);

    // lines 必传：建单入口（POST /sales/orders）由 schema 保证——带 quotationId 时分发到
    // convertQuotation、不进此处，不带时 lines 必填；service 行为不动。
    for (const item of input.lines!) {
      const sku = await tx.findSku(item.skuId);
      if (!sku) throw new DomainError('NOT_FOUND', `SKU ${item.skuId} 不存在`, 404);

      /** 行价按量取档：先查阶梯价，无档回落 PriceList 现行价 */
      const { price } = await resolveUnitPrice(tx, sku.id, item.quantity);

      const lineId = randomUUID();
      // 逐批占用：FEFO 序（到期日升序、无期限最后，其余 batchCode/location/id）逐批取
      // min(available, 剩余需求)，过期批次跳过不可占用；每批一条占用明细；
      // 非过期总 available 不足整行 409（与旧库存不足同错），事务回滚不留半截占用。
      // 同一订单多行同 SKU 时逐行重取批次，前行占用已落库、后行看到的是扣减后的 available。
      const lots = allocatableLots(await tx.listLotsBySku(sku.id));
      const totalAvailable = lots.reduce((sum, lot) => sum + lot.availableQty, 0);
      if (totalAvailable < item.quantity) {
        throw new DomainError('INSUFFICIENT_STOCK', `SKU ${sku.id} 可用库存不足`, 409);
      }
      let remaining = item.quantity;
      for (const lot of lots) {
        if (remaining <= 0) break;
        const taken = Math.min(lot.availableQty, remaining);
        if (taken <= 0) continue;
        lot.availableQty -= taken;
        lot.reservedQty += taken;
        await tx.saveLot(lot);
        const createdAt = nextReservationCreatedAt();
        await tx.saveReservation({
          id: randomUUID(),
          tenantId: TENANT_ID,
          orderId,
          orderNo,
          orderLineId: lineId,
          skuId: sku.id,
          lotId: lot.id,
          batchCode: lot.batchCode,
          location: lot.location,
          quantity: taken,
          remainingQty: taken,
          status: 'active',
          createdAt,
          updatedAt: createdAt,
          closedAt: null,
        });
        remaining -= taken;
      }

      total = addMoney(total, multiplyMoney(price, item.quantity));
      lines.push({
        id: lineId,
        skuId: sku.id,
        quantity: item.quantity,
        unitPrice: price,
      });
    }

    // 信用额度校验：total 算完、saveOrder 之前；超限抛 409，事务回滚释放本单占用。
    // 仅挂客户且额度非 null（不限额）时校验，散客不校验。已用额度在 tx 内分页拉
    // 该客户订单/核销/退货计算（含草稿，口径见 domain/credit.ts）。
    if (customer && customer.creditLimit !== null) {
      const [orders, allocations, rmas] = await Promise.all([
        this.collectAll((p) => tx.listOrders(p)),
        this.collectAll((p) => tx.listAllocations(p)),
        this.collectAll((p) => tx.listRmas(p)),
      ]);
      const used = creditUsedAmount(
        orders.filter((o) => o.customerId === customer.id),
        refundedAmountsByOrder(rmas),
        allocatedByOrderMap(allocations, 'receipt'),
      );
      assertCreditLimit(customer, used, total.amount);
    }

    const order: SalesOrder = {
      id: orderId,
      tenantId: TENANT_ID,
      orderNo,
      ...(customerId ? { customerId } : {}),
      status: 'draft',
      lines,
      total,
      createdAt: new Date().toISOString(),
    };
    await tx.saveOrder(order);
    return order;
  }

  /** 履约：出库扣减——占用量转出库，总量减少，可用量不变（整单同一事务） */
  async fulfillOrder(id: string): Promise<SalesOrder> {
    return this.db.runInTransaction(async (tx) => {
      const order = await tx.findOrder(id);
      if (!order) throw new DomainError('NOT_FOUND', `订单 ${id} 不存在`, 404);
      assertTransition(order.status, 'fulfilled');
      await deductReservedForOrder(tx, order);
      order.status = 'fulfilled';
      await tx.saveOrder(order);
      // 总账：履约确认收入 / 成本，同事务生成已记账凭证（幂等键防发货联动重复生成）
      await this.ledger.postSalesFulfillment(tx, order);
      return order;
    });
  }

  /**
   * 草稿单确认：draft -> confirmed，库存已在建单时占用，此处只改状态。
   * 命中销售订单审批规则时只生成审批实例、返回仍 draft 的订单（审批中，不确认），
   * 全部通过后由 ApprovalService 推进到 confirmed；未命中走原确认。
   * actor 为发起人（controller 传真实账号），发起本身不落审批记录。
   */
  async confirmOrder(id: string, actor?: ApprovalActor): Promise<SalesOrder> {
    void actor;
    return this.db.runInTransaction(async (tx) => {
      const order = await this.requireOrder(id, tx);
      assertTransition(order.status, 'confirmed');
      const instance = await this.approvals.ensureInstance(
        tx,
        'sales_order',
        order.id,
        order.orderNo,
        order.total,
      );
      if (instance) return order;
      order.status = 'confirmed';
      await tx.saveOrder(order);
      return order;
    });
  }

  /**
   * 取消：仅 draft / confirmed 可取消（ORDER_TRANSITIONS 已定义），paid 不可；
   * 释放占用回可用量、总量不变（整单同一事务）。新单按占用明细逐条释放回原批原仓；
   * 存量旧单（无占用记录）走旧聚合逻辑（第一批 min 推算）。
   */
  async cancelOrder(id: string): Promise<SalesOrder> {
    return this.db.runInTransaction(async (tx) => {
      const order = await tx.findOrder(id);
      if (!order) throw new DomainError('NOT_FOUND', `订单 ${id} 不存在`, 404);
      assertTransition(order.status, 'cancelled');
      if (!(await releaseReservationsForOrder(tx, order.id))) {
        for (const line of order.lines) {
          const lot = await tx.findLotBySku(line.skuId);
          if (!lot) continue;
          const released = Math.min(line.quantity, lot.reservedQty);
          lot.reservedQty -= released;
          lot.availableQty += released;
          await tx.saveLot(lot);
        }
      }
      order.status = 'cancelled';
      await tx.saveOrder(order);
      await this.approvals.cancelPending(tx, 'sales_order', order.id);
      return order;
    });
  }

  /** 分页循环拉全量（额度校验用，与 DashboardService.collectAll 同款）：直到 collected >= total 或某页为空才停 */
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

  private async requireOrder(id: string, db: DatabasePort = this.db): Promise<SalesOrder> {
    const order = await db.findOrder(id);
    if (!order) throw new DomainError('NOT_FOUND', `订单 ${id} 不存在`, 404);
    return order;
  }
}
