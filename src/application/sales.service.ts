import { Injectable } from '@nestjs/common';
import { addMoney, multiplyMoney, zeroMoney } from '../domain/money';
import { randomUUID } from 'node:crypto';
import type {
  CreateOrderRequest,
  OrderLine,
  PageQueryParams,
  SalesOrder,
} from '@erp/contracts';
import { DatabasePort, DomainError } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { deductReservedForOrder } from '../domain/fulfill';
import { resolveUnitPrice } from '../domain/pricing';
import { assertTransition } from '../domain/order-state';
import { ApprovalService, type ApprovalActor } from './approval.service';

export const TENANT_ID = '00000000-0000-4000-8000-000000000001';

@Injectable()
export class SalesService {
  private readonly approvals: ApprovalService;

  constructor(private readonly db: DatabasePort) {
    this.approvals = new ApprovalService(db);
  }

  listOrders(params: PageQueryParams) {
    return this.db.listOrders(params);
  }

  /** 金额只由服务端按价格表计算，请求体不含任何金额字段；customerId 传了则校验客户存在 */
  async createOrder(input: CreateOrderRequest): Promise<SalesOrder> {
    return this.db.runInTransaction((tx) => this.createOrderInTransaction(tx, input));
  }

  /**
   * 建单事务核：客户校验、逐行定价、库存检查与占用、建单。
   * 报价转单复用同一核，与报价置确认同处一个事务内（见 QuotationService.convertQuotation）。
   */
  async createOrderInTransaction(tx: DatabasePort, input: CreateOrderRequest): Promise<SalesOrder> {
    let customerId: string | undefined;
    if (input.customerId) {
      const customer = await tx.findCustomer(input.customerId);
      if (!customer) throw new DomainError('NOT_FOUND', `客户 ${input.customerId} 不存在`, 404);
      customerId = customer.id;
    }

    const lines: OrderLine[] = [];
    let total = zeroMoney();

    // lines 必传：建单入口（POST /sales/orders）由 schema 保证——带 quotationId 时分发到
    // convertQuotation、不进此处，不带时 lines 必填；service 行为不动。
    for (const item of input.lines!) {
      const sku = await tx.findSku(item.skuId);
      if (!sku) throw new DomainError('NOT_FOUND', `SKU ${item.skuId} 不存在`, 404);

      /** 行价按量取档：先查阶梯价，无档回落 PriceList 现行价 */
      const { price } = await resolveUnitPrice(tx, sku.id, item.quantity);

      const lot = await tx.findLotBySku(sku.id);
      if (!lot || lot.availableQty < item.quantity) {
        throw new DomainError('INSUFFICIENT_STOCK', `SKU ${sku.id} 可用库存不足`, 409);
      }

      lot.availableQty -= item.quantity;
      lot.reservedQty += item.quantity;
      await tx.saveLot(lot);

      total = addMoney(total, multiplyMoney(price, item.quantity));
      lines.push({
        id: randomUUID(),
        skuId: sku.id,
        quantity: item.quantity,
        unitPrice: price,
      });
    }

    const order: SalesOrder = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      orderNo: await nextDocNo('SO', (p) => tx.listOrders(p), (o) => o.orderNo),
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

  /** 取消：仅 draft / confirmed 可取消（ORDER_TRANSITIONS 已定义），paid 不可；取消释放占用库存回可用量，总量不变（整单同一事务） */
  async cancelOrder(id: string): Promise<SalesOrder> {
    return this.db.runInTransaction(async (tx) => {
      const order = await tx.findOrder(id);
      if (!order) throw new DomainError('NOT_FOUND', `订单 ${id} 不存在`, 404);
      assertTransition(order.status, 'cancelled');
      for (const line of order.lines) {
        const lot = await tx.findLotBySku(line.skuId);
        if (!lot) continue;
        const released = Math.min(line.quantity, lot.reservedQty);
        lot.reservedQty -= released;
        lot.availableQty += released;
        await tx.saveLot(lot);
      }
      order.status = 'cancelled';
      await tx.saveOrder(order);
      await this.approvals.cancelPending(tx, 'sales_order', order.id);
      return order;
    });
  }

  private async requireOrder(id: string, db: DatabasePort = this.db): Promise<SalesOrder> {
    const order = await db.findOrder(id);
    if (!order) throw new DomainError('NOT_FOUND', `订单 ${id} 不存在`, 404);
    return order;
  }
}
