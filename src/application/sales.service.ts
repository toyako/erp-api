import { Injectable } from '@nestjs/common';
import { addMoney, multiplyMoney, zeroMoney } from '../domain/money';
import { randomUUID } from 'node:crypto';
import type {
  CreateOrderRequest,
  Customer,
  OrderLine,
  PageQueryParams,
  SalesOrder,
  UpdateOrderRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { TENANT_ID } from '../domain/tenant';
import { assertCreditLimit, creditUsedAmount } from '../domain/credit';
import {
  allocatedByOrderMap,
  receivableAmounts,
  refundedAmountsByOrder,
} from '../domain/finance';
import { nextDocNo } from '../domain/doc-no';
import { allocatableLots } from '../domain/expiry';
import { deductReservedForOrder } from '../domain/fulfill';
import { releaseReservationsForOrder } from '../domain/reservations';
import { resolveUnitPrice } from '../domain/pricing';
import { assertTransition } from '../domain/order-state';
import { AccountingService } from './accounting.service';
import { ApprovalService, type ApprovalActor } from './approval.service';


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

  /** 列表响应填派生金额 paidAmount / remainingAmount（批量查核销 + 退货汇总，不逐单 N+1） */
  async listOrders(params: PageQueryParams): Promise<Page<SalesOrder>> {
    const page = await this.db.listOrders(params);
    return { ...page, items: await this.withDerivedAmounts(this.db, page.items) };
  }

  /** 详情响应同列表口径填派生金额；不存在返回 null（与旧签名一致） */
  async findOrder(id: string): Promise<SalesOrder | null> {
    const order = await this.db.findOrder(id);
    if (!order) return null;
    return (await this.withDerivedAmounts(this.db, [order]))[0]!;
  }

  /**
   * 派生金额填充（读路径，不落库，返回副本）：口径与应收 / 账龄一致，复用
   * receivableAmounts——paidAmount = 已核销（上限净应收，总额扣已退款），
   * remainingAmount = 净应收 − 已核销；无核销为 0 / 全额，分界前旧单走桥接口径。
   * 核销与退货各全量拉一次按订单汇总，列表整页共用。
   */
  private async withDerivedAmounts(
    db: DatabasePort,
    orders: SalesOrder[],
  ): Promise<SalesOrder[]> {
    if (orders.length === 0) return orders;
    const [allocations, rmas] = await Promise.all([
      this.collectAll((p) => db.listAllocations(p)),
      this.collectAll((p) => db.listRmas(p)),
    ]);
    const allocated = allocatedByOrderMap(allocations, 'receipt');
    const refunded = refundedAmountsByOrder(rmas);
    return orders.map((order) => {
      const { settled, unsettled } = receivableAmounts(order, refunded, allocated);
      return {
        ...order,
        paidAmount: { amount: settled, currency: order.total.currency },
        remainingAmount: { amount: unsettled, currency: order.total.currency },
      };
    });
  }

  /** 订单占用明细：该单逐批占了哪些仓/批（createdAt 升序即占用顺序）；订单不存在 404 */
  async listOrderReservations(id: string, params: PageQueryParams) {
    const order = await this.db.findOrder(id);
    if (!order) throw new DomainError('NOT_FOUND', `订单 ${id} 不存在`, 404);
    return this.db.listReservations(params, { orderId: id });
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

    // 订单 id / 单号先定：占用明细要带 orderId / orderNo 逐批落记录
    const orderId = randomUUID();
    const orderNo = await nextDocNo('SO', (p) => tx.listOrders(p), (o) => o.orderNo);

    // lines 必传：建单入口（POST /sales/orders）由 schema 保证——带 quotationId 时分发到
    // convertQuotation、不进此处，不带时 lines 必填；service 行为不动。
    const { lines, total } = await this.reserveLines(tx, orderId, orderNo, input.lines!);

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

  /**
   * 逐行定价 + 逐批占用（建单与草稿改行共用同一路径）：行价按量取档、FEFO 逐批占用
   * 落明细、库存不足整行 409 由事务回滚。返回新行（新 lineId）与重算总额。
   */
  private async reserveLines(
    tx: DatabasePort,
    orderId: string,
    orderNo: string,
    items: { skuId: string; quantity: number }[],
  ): Promise<{ lines: OrderLine[]; total: SalesOrder['total'] }> {
    const lines: OrderLine[] = [];
    let total = zeroMoney();
    for (const item of items) {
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

    return { lines, total };
  }

  /** 履约：出库扣减——占用量转出库，总量减少，可用量不变（整单同一事务） */
  async fulfillOrder(id: string): Promise<SalesOrder> {
    return this.db.runInTransaction((tx) => this.fulfillInTransaction(tx, id));
  }

  private async fulfillInTransaction(tx: DatabasePort, id: string): Promise<SalesOrder> {
    const order = await this.requireOrder(id, tx);
    assertTransition(order.status, 'fulfilled');
    await deductReservedForOrder(tx, order);
    order.status = 'fulfilled';
    await tx.saveOrder(order);
    // 总账：履约确认收入 / 成本，同事务生成已记账凭证（幂等键防发货联动重复生成）
    await this.ledger.postSalesFulfillment(tx, order);
    return order;
  }

  /**
   * 草稿单确认：draft -> confirmed，库存已在建单时占用，此处只改状态。
   * 命中销售订单审批规则时只生成审批实例、返回仍 draft 的订单（审批中，不确认），
   * 全部通过后由 ApprovalService 推进到 confirmed；未命中走原确认。
   * actor 为发起人（controller 传真实账号），发起本身不落审批记录。
   */
  async confirmOrder(id: string, actor?: ApprovalActor): Promise<SalesOrder> {
    void actor;
    return this.db.runInTransaction((tx) => this.confirmInTransaction(tx, id));
  }

  private async confirmInTransaction(tx: DatabasePort, id: string): Promise<SalesOrder> {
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
  }

  /**
   * 取消：仅 draft / confirmed 可取消（ORDER_TRANSITIONS 已定义），paid 不可；
   * 已有收款核销（部分收款，allocated > 0）拦截 DOCUMENT_NOT_CANCELLABLE，
   * 引导先作废收款单再取消，避免核销记录悬空、应收口径对不上；
   * 无核销时释放占用回可用量、总量不变（整单同一事务）。新单按占用明细逐条释放
   * 回原批原仓；存量旧单（无占用记录）走旧聚合逻辑（第一批 min 推算）。
   */
  async cancelOrder(id: string): Promise<SalesOrder> {
    return this.db.runInTransaction((tx) => this.cancelInTransaction(tx, id));
  }

  private async cancelInTransaction(tx: DatabasePort, id: string): Promise<SalesOrder> {
    const order = await this.requireOrder(id, tx);
    assertTransition(order.status, 'cancelled');
    const allocations = await this.collectAll((p) =>
      tx.listAllocations(p, { orderId: order.id, docType: 'receipt' }),
    );
    const allocated = allocations.reduce((sum, a) => sum + a.amount.amount, 0);
    if (allocated > 0) {
      throw new DomainError(
        'DOCUMENT_NOT_CANCELLABLE',
        `订单 ${order.orderNo} 已有收款核销 ¥${(allocated / 100).toFixed(2)}，不可直接取消；` +
          '请先作废收款单（作废会自动删除核销）再取消订单',
        409,
      );
    }
    await this.releaseOrderReservations(tx, order);
    order.status = 'cancelled';
    await tx.saveOrder(order);
    await this.approvals.cancelPending(tx, 'sales_order', order.id);
    return order;
  }

  /** 释放订单全部占用：有占用记录逐条释放回原批；存量旧单（无记录）走旧聚合推算 */
  private async releaseOrderReservations(tx: DatabasePort, order: SalesOrder): Promise<void> {
    if (await releaseReservationsForOrder(tx, order.id)) return;
    for (const line of order.lines) {
      const lot = await tx.findLotBySku(line.skuId);
      if (!lot) continue;
      const released = Math.min(line.quantity, lot.reservedQty);
      lot.reservedQty -= released;
      lot.availableQty += released;
      await tx.saveLot(lot);
    }
  }

  /**
   * PATCH /sales/orders/:id 唯一入口：状态流转（confirmed / fulfilled / cancelled）
   * 与草稿编辑字段（customerId / lines）共用一个 body。
   * 处理顺序（同传时）：先编辑、后状态流转，同一事务——编辑仅草稿可改，
   * 改完再确认时审批门槛按新总额判定；任一步失败整单回滚，不留半截。
   * 审批驳回后订单保持 draft（见 ApprovalService.applyRejected），
   * 驳回后可在此改客户 / 行再重新确认发起审批。
   * 响应填派生金额 paidAmount / remainingAmount（与列表 / 详情同口径）。
   */
  async updateOrder(
    id: string,
    input: UpdateOrderRequest,
    actor?: ApprovalActor,
  ): Promise<SalesOrder> {
    void actor;
    const hasEdit = input.customerId !== undefined || input.lines !== undefined;
    if (!input.status && !hasEdit) {
      throw new DomainError(
        'INVALID_STATE',
        '未指定要修改的内容：请传 status（确认 / 履约 / 取消）或草稿编辑字段 customerId / lines',
        400,
      );
    }
    return this.db.runInTransaction(async (tx) => {
      let order = await this.requireOrder(id, tx);
      if (hasEdit) order = await this.editDraftInTransaction(tx, order, input);
      if (input.status === 'confirmed') {
        // paid → confirmed 回退边只可由收款单作废触发，PATCH 不可直达（原 controller 口径下沉）
        if (order.status === 'paid') {
          throw new DomainError('INVALID_STATE', '已付款订单不可直接回退到已确认', 409);
        }
        order = await this.confirmInTransaction(tx, id);
      } else if (input.status === 'fulfilled') {
        order = await this.fulfillInTransaction(tx, id);
      } else if (input.status === 'cancelled') {
        order = await this.cancelInTransaction(tx, id);
      }
      return (await this.withDerivedAmounts(tx, [order]))[0]!;
    });
  }

  /**
   * 草稿编辑：仅 draft 可改客户 / 行，非草稿抛引导错误。
   * - 改客户：传 null 清除客户（转散客），传 id 校验存在；
   * - 改行：先释放旧占用、再按建单同一路径重新定价占用（reserveLines），
   *   库存不足整单回滚，旧占用不丢；
   * - 改后客户挂额度时重走信用校验（已用额度不含本单旧额，本单按新总额计）；
   * - 编辑会终止在途审批（金额 / 内容已变，须重新确认发起），避免按旧快照审新单。
   */
  private async editDraftInTransaction(
    tx: DatabasePort,
    order: SalesOrder,
    input: UpdateOrderRequest,
  ): Promise<SalesOrder> {
    if (order.status !== 'draft') {
      throw new DomainError(
        'INVALID_STATE',
        `销售订单 ${order.orderNo} 当前状态 ${order.status} 不可编辑，仅草稿可改客户 / 行；` +
          '已确认订单请取消后重新建单，已付款 / 已履约请走退货流程',
        409,
      );
    }
    let customer: Customer | undefined;
    if (input.customerId !== undefined) {
      if (input.customerId === null) {
        delete order.customerId;
      } else {
        const found = await tx.findCustomer(input.customerId);
        if (!found) throw new DomainError('NOT_FOUND', `客户 ${input.customerId} 不存在`, 404);
        customer = found;
        order.customerId = found.id;
      }
    } else if (order.customerId) {
      customer = (await tx.findCustomer(order.customerId)) ?? undefined;
    }

    if (input.lines !== undefined) {
      if (input.lines.length === 0) {
        throw new DomainError(
          'INVALID_STATE',
          '订单行不能为空：请至少保留一行，或直接取消订单',
          400,
        );
      }
      await this.releaseOrderReservations(tx, order);
      const { lines, total } = await this.reserveLines(tx, order.id, order.orderNo, input.lines);
      order.lines = lines;
      order.total = total;
    }

    if (customer && customer.creditLimit !== null) {
      const [orders, allocations, rmas] = await Promise.all([
        this.collectAll((p) => tx.listOrders(p)),
        this.collectAll((p) => tx.listAllocations(p)),
        this.collectAll((p) => tx.listRmas(p)),
      ]);
      const used = creditUsedAmount(
        orders.filter((o) => o.customerId === customer.id && o.id !== order.id),
        refundedAmountsByOrder(rmas),
        allocatedByOrderMap(allocations, 'receipt'),
      );
      assertCreditLimit(customer, used, order.total.amount);
    }

    await tx.saveOrder(order);
    await this.approvals.cancelPending(tx, 'sales_order', order.id);
    return order;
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
