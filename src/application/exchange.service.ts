import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DEFAULT_LOCATION } from '@erp/contracts';
import { resolveUnitPrice } from '../domain/pricing';
import type {
  CreateExchangeRequest,
  Exchange,
  ExchangeStatus,
  PageQueryParams,
  PaymentVoucher,
  ReceiptVoucher,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { allocatableLots } from '../domain/expiry';
import { assertExchangeTransition } from '../domain/exchange-state';
import { resolveDefaultLocationCode } from '../domain/warehouse-location';
import { AccountingService } from './accounting.service';
import { TENANT_ID } from '../domain/tenant';

/**
 * 占可退余量的状态：requested 起即占额（防多单待审核叠加超量），
 * approved / received / exchanged 继续占；rejected / cancelled 是终态释放，不占。
 */
const COUNTED_STATUSES: readonly ExchangeStatus[] = ['requested', 'approved', 'received', 'exchanged'];

/** 退货单占可退余量的状态（与 RmaService 同款；换货与退货共享同一可退余量） */
const RMA_COUNTED_STATUSES: readonly string[] = ['requested', 'approved', 'received', 'refunded'];

@Injectable()
export class ExchangeService {
  private readonly ledger: AccountingService;

  constructor(private readonly db: DatabasePort) {
    this.ledger = new AccountingService(db);
  }

  listExchanges(params: PageQueryParams) {
    return this.db.listExchanges(params);
  }

  async findExchange(id: string): Promise<Exchange> {
    const found = await this.db.findExchange(id);
    if (!found) throw new DomainError('NOT_FOUND', `换货单 ${id} 不存在`, 404);
    return found;
  }

  /**
   * 建单校验：订单存在且已履约（fulfilled，现有口径无 completed）且已送达
   * （有发货单时须至少一张 delivered；无发货单的历史直达履约单兼容放行）；
   * 退货 SKU 在该单里；退回数量不超过可退余量（行数量 − 退货已占 − 换货已占，
   * requested 起即占额，退货与换货共享）；换入 SKU 存在。
   * 差价由服务端算：换入数量 × 换入单价（按量取档）− 退货数量 × 订单行单价；
   * 正数=客户补差价，负数=应退差价，完成换货时生成已确认收/付款单结算，不走真实支付。
   */
  async createExchange(input: CreateExchangeRequest): Promise<Exchange> {
    return this.db.runInTransaction(async (tx) => {
      const order = await tx.findOrder(input.orderId);
      if (!order) throw new DomainError('NOT_FOUND', `订单 ${input.orderId} 不存在`, 404);
      if (order.status !== 'fulfilled') {
        throw new DomainError(
          'INVALID_STATE',
          `订单 ${order.orderNo} 还没履约发货，不能换货：请先完成发货并确认送达，再回来建换货单`,
          409,
        );
      }
      await this.assertDelivered(tx, order.id, order.orderNo);
      const line = order.lines.find((l) => l.skuId === input.returnSkuId);
      if (!line) {
        throw new DomainError('INVALID_STATE', `订单 ${order.orderNo} 里没有该 SKU`, 400);
      }
      const remaining = await this.remainingQty(tx, order.id, input.returnSkuId, line.quantity);
      if (input.returnQty > remaining) {
        throw new DomainError(
          'RETURN_QUANTITY_EXCEEDED',
          `换货退回数量超过可退余量：该商品订单共 ${line.quantity} 件，最多还能退回 ${Math.max(remaining, 0)} 件，请把换货退回数量改到 ${Math.max(remaining, 0)} 件以内再提交（已有待审核的退货/换货单也占余量，可先取消不需要的单据再申请）`,
          409,
        );
      }
      const exchangeSku = await tx.findSku(input.exchangeSkuId);
      if (!exchangeSku) throw new DomainError('NOT_FOUND', `换入 SKU ${input.exchangeSkuId} 不存在`, 404);
      const { price: newUnitPrice } = await resolveUnitPrice(tx, input.exchangeSkuId, input.exchangeQty);
      const diff = input.exchangeQty * newUnitPrice.amount - input.returnQty * line.unitPrice.amount;
      const exchange: Exchange = {
        id: randomUUID(),
        tenantId: TENANT_ID,
        exchangeNo: await nextDocNo('EXC', (p) => tx.listExchanges(p), (e) => e.exchangeNo),
        orderId: order.id,
        returnSkuId: input.returnSkuId,
        returnQty: input.returnQty,
        exchangeSkuId: input.exchangeSkuId,
        exchangeQty: input.exchangeQty,
        diffAmount: { amount: diff, currency: 'CNY' },
        status: 'requested',
        rejectReason: null,
        createdAt: new Date().toISOString(),
        receivedAt: null,
        exchangedAt: null,
      };
      await tx.saveExchange(exchange);
      return exchange;
    });
  }

  /**
   * 审核：通过前按同一口径复查可退余量（排除本单后，累计仍不得超订单量），
   * 防并发建单或存量脏数据绕过建单校验；超量拦截并引导先处理其他单据。
   */
  async approveExchange(id: string): Promise<Exchange> {
    return this.db.runInTransaction(async (tx) => {
      const exchange = await tx.findExchange(id);
      if (!exchange) throw new DomainError('NOT_FOUND', `换货单 ${id} 不存在`, 404);
      assertExchangeTransition(exchange.status, 'approved');
      const order = await tx.findOrder(exchange.orderId);
      const line = order?.lines.find((l) => l.skuId === exchange.returnSkuId);
      if (!order || !line) {
        throw new DomainError(
          'INVALID_STATE',
          `换货单 ${exchange.exchangeNo} 对应的订单或商品行不存在，不能审核：请先核对原订单，再决定驳回本单`,
          409,
        );
      }
      const remainingForThis = await this.remainingQty(
        tx,
        order.id,
        exchange.returnSkuId,
        line.quantity,
        exchange.id,
      );
      if (exchange.returnQty > remainingForThis) {
        throw new DomainError(
          'RETURN_QUANTITY_EXCEEDED',
          `换货退回数量超过可退余量：该商品订单共 ${line.quantity} 件，扣除其他退货/换货单后最多还能退回 ${Math.max(remainingForThis, 0)} 件，本单退回 ${exchange.returnQty} 件无法审核通过，请先取消或驳回多余的退货/换货单，或驳回本单让客户按 ${Math.max(remainingForThis, 0)} 件以内重新申请`,
          409,
        );
      }
      exchange.status = 'approved';
      await tx.saveExchange(exchange);
      return exchange;
    });
  }

  /** 驳回：原因必填（无原因 400），落库到 rejectReason；只允许 requested → rejected */
  async rejectExchange(id: string, reason: string): Promise<Exchange> {
    const exchange = await this.requireExchange(id);
    if (!reason?.trim()) {
      throw new DomainError('INVALID_STATE', '驳回原因不能为空', 400);
    }
    assertExchangeTransition(exchange.status, 'rejected');
    exchange.status = 'rejected';
    exchange.rejectReason = reason.trim();
    await this.db.saveExchange(exchange);
    return exchange;
  }

  /**
   * 收货：退货腿回补库存，与退货 receive 同款——最早批次加数，无批次新建
   * （batchCode=换货单号，默认主仓）；退货无到期日入参，新建批次效期为 null
   * （无期限），合并既有批次不改其效期；整单同一事务。
   */
  async receiveExchange(id: string): Promise<Exchange> {
    return this.db.runInTransaction(async (tx) => {
      const exchange = await tx.findExchange(id);
      if (!exchange) throw new DomainError('NOT_FOUND', `换货单 ${id} 不存在`, 404);
      assertExchangeTransition(exchange.status, 'received');
      const lot = await tx.findLotBySku(exchange.returnSkuId);
      if (lot) {
        lot.availableQty += exchange.returnQty;
        lot.totalQty += exchange.returnQty;
        await tx.saveLot(lot);
      } else {
        await tx.saveLot({
          id: randomUUID(),
          tenantId: TENANT_ID,
          skuId: exchange.returnSkuId,
          batchCode: exchange.exchangeNo,
          location: await resolveDefaultLocationCode(tx, DEFAULT_LOCATION),
          availableQty: exchange.returnQty,
          reservedQty: 0,
          totalQty: exchange.returnQty,
          expiryDate: null,
          // 换货回补新批次未编货位，3D 展示时前端派生占位
          shelfPosition: null,
        });
      }
      exchange.status = 'received';
      exchange.receivedAt = new Date().toISOString();
      await tx.saveExchange(exchange);
      return exchange;
    });
  }

  /**
   * 完成换货：换入 SKU 从库存扣数（未被占用的量：总量与可用量同减），
   * 按 FEFO 序逐批扣（到期早的先出、无期限最后），过期批次跳过不可换出；
   * 非过期可用总量不足 409；差价同事务结算（见 settleDiff）；整单同一事务。
   */
  async completeExchange(id: string): Promise<Exchange> {
    return this.db.runInTransaction(async (tx) => {
      const exchange = await tx.findExchange(id);
      if (!exchange) throw new DomainError('NOT_FOUND', `换货单 ${id} 不存在`, 404);
      assertExchangeTransition(exchange.status, 'exchanged');
      const lots = allocatableLots(await tx.listLotsBySku(exchange.exchangeSkuId));
      const totalAvailable = lots.reduce((sum, lot) => sum + lot.availableQty, 0);
      if (totalAvailable < exchange.exchangeQty) {
        throw new DomainError(
          'INSUFFICIENT_STOCK',
          `换入 SKU 库存不足（可用 ${totalAvailable} 件，需 ${exchange.exchangeQty} 件）`,
          409,
        );
      }
      let remaining = exchange.exchangeQty;
      for (const lot of lots) {
        if (remaining <= 0) break;
        const taken = Math.min(lot.availableQty, remaining);
        if (taken <= 0) continue;
        lot.totalQty -= taken;
        lot.availableQty = lot.totalQty - lot.reservedQty;
        await tx.saveLot(lot);
        remaining -= taken;
      }
      exchange.status = 'exchanged';
      exchange.exchangedAt = new Date().toISOString();
      await tx.saveExchange(exchange);
      await this.settleDiff(tx, exchange);
      return exchange;
    });
  }

  /**
   * 差价账面结算（与完成换货同事务，失败整单回滚）：
   * diff > 0 客户补钱 → 已确认收款单挂预收（不挂订单、不核销，借银行 / 贷预收）；
   * diff < 0 应退差价 → 已确认付款单退款（借预付 / 贷银行）；diff = 0 / 无差价不生成。
   * 不复用 ReceiptVoucherService / PaymentVoucherService 的建单+确认方法：它们在
   * 调用方事务外用 this.db 另开事务，且预收强制挂客户（散客订单可无客户）、
   * 预付强制挂供应商（退客户差价没有供应商），调用会破坏原子性或直接被拦。
   * 改为同事务直建已确认单据，并复用 AccountingService 的确认凭证生成；
   * 单据 remark 写换货单号留痕，收款单在订单有客户时挂该客户。
   */
  private async settleDiff(tx: DatabasePort, exchange: Exchange): Promise<void> {
    const diff = exchange.diffAmount?.amount ?? 0;
    if (diff === 0) return;
    const currency = exchange.diffAmount?.currency ?? 'CNY';
    const now = new Date().toISOString();
    if (diff > 0) {
      const order = await tx.findOrder(exchange.orderId);
      const voucher: ReceiptVoucher = {
        id: randomUUID(),
        tenantId: TENANT_ID,
        receiptNo: await nextDocNo('RC', (p) => tx.listReceiptVouchers(p), (v) => v.receiptNo),
        ...(order?.customerId ? { customerId: order.customerId } : {}),
        amount: { amount: diff, currency },
        method: 'bank',
        status: 'confirmed',
        remark: `换货差价补款 ${exchange.exchangeNo}（挂预收，未核销订单）`,
        createdAt: now,
        confirmedAt: now,
      };
      await tx.saveReceiptVoucher(voucher);
      await this.ledger.postReceiptConfirmed(tx, voucher, 0);
    } else {
      const voucher: PaymentVoucher = {
        id: randomUUID(),
        tenantId: TENANT_ID,
        paymentNo: await nextDocNo('PY', (p) => tx.listPaymentVouchers(p), (v) => v.paymentNo),
        amount: { amount: -diff, currency },
        method: 'bank',
        status: 'confirmed',
        remark: `换货差价退款 ${exchange.exchangeNo}`,
        createdAt: now,
        confirmedAt: now,
      };
      await tx.savePaymentVoucher(voucher);
      await this.ledger.postPaymentConfirmed(tx, voucher, 0);
    }
  }

  /**
   * 取消：只改状态，不动库存。已收货（received）后退回商品已回补库存，
   * 不许直接取消（会账实不符），拦截引导完成换货或另走退货流程；
   * requested / approved 仍可取消并释放可退余量。
   */
  async cancelExchange(id: string): Promise<Exchange> {
    const exchange = await this.requireExchange(id);
    if (exchange.status === 'received') {
      throw new DomainError(
        'DOCUMENT_NOT_CANCELLABLE',
        `换货单 ${exchange.exchangeNo} 已收到退回商品并回补库存，不能直接取消：请完成换货，或另建退货单走退货退款流程处理`,
        409,
      );
    }
    assertExchangeTransition(exchange.status, 'cancelled');
    exchange.status = 'cancelled';
    await this.db.saveExchange(exchange);
    return exchange;
  }

  /**
   * 可退余量 = 订单行数量 − 退货已占 − 换货已占（requested 起占额，
   * rejected / cancelled 释放）；excludeExchangeId 供审核复查时排除本单自身。
   */
  private async remainingQty(
    db: DatabasePort,
    orderId: string,
    skuId: string,
    lineQty: number,
    excludeExchangeId?: string,
  ): Promise<number> {
    const rmaUsed = (await this.collectAllRmas(db))
      .filter((r) => r.orderId === orderId && r.skuId === skuId && RMA_COUNTED_STATUSES.includes(r.status))
      .reduce((n, r) => n + r.quantity, 0);
    const exchangeUsed = (await this.collectAllExchanges(db))
      .filter(
        (e) =>
          e.id !== excludeExchangeId &&
          e.orderId === orderId &&
          e.returnSkuId === skuId &&
          COUNTED_STATUSES.includes(e.status),
      )
      .reduce((n, e) => n + e.returnQty, 0);
    return lineQty - rmaUsed - exchangeUsed;
  }

  /**
   * 换货限已送达：订单有未取消发货单时，须至少一张已送达（delivered）；
   * 无发货单的历史直达履约单兼容放行（存量演示单据行为不变）。
   */
  private async assertDelivered(db: DatabasePort, orderId: string, orderNo: string): Promise<void> {
    const shipments: { status: string }[] = [];
    let page = 1;
    for (;;) {
      const result = await db.listShipments({ page, pageSize: 200 });
      shipments.push(...result.items.filter((s) => s.orderId === orderId && s.status !== 'cancelled'));
      if (page * 200 >= result.total || result.items.length === 0) break;
      page += 1;
    }
    if (shipments.length > 0 && !shipments.some((s) => s.status === 'delivered')) {
      throw new DomainError(
        'INVALID_STATE',
        `订单 ${orderNo} 尚未送达，送达后才能换货：请先在发货单里确认送达，再回来建换货单`,
        409,
      );
    }
  }

  /** 余量校验用：分页循环拉全量退货单（与 RmaService 同款） */
  private async collectAllRmas(db: DatabasePort) {
    const all: import('@erp/contracts').Rma[] = [];
    let page = 1;
    for (;;) {
      const result = await db.listRmas({ page, pageSize: 200 });
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }

  /** 余量校验用：分页循环拉全量换货单 */
  private async collectAllExchanges(db: DatabasePort): Promise<Exchange[]> {
    const all: Exchange[] = [];
    let page = 1;
    for (;;) {
      const result: Page<Exchange> = await db.listExchanges({ page, pageSize: 200 });
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }

  private async requireExchange(id: string): Promise<Exchange> {
    const exchange = await this.db.findExchange(id);
    if (!exchange) throw new DomainError('NOT_FOUND', `换货单 ${id} 不存在`, 404);
    return exchange;
  }
}
