import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DEFAULT_LOCATION } from '@erp/contracts';
import { multiplyMoney } from '../domain/money';
import type {
  CreateRmaRequest,
  Exchange,
  ExchangeStatus,
  PageQueryParams,
  Rma,
  RmaStatus,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { assertRmaTransition } from '../domain/rma-state';
import { resolveDefaultLocationCode } from '../domain/warehouse-location';
import { AccountingService } from './accounting.service';
import { TENANT_ID } from '../domain/tenant';

/**
 * 占可退余量的状态：requested 起即占额（防多单待审核叠加超量），
 * approved / received / refunded 继续占；rejected / cancelled 是终态释放，不占。
 */
const COUNTED_STATUSES: readonly RmaStatus[] = ['requested', 'approved', 'received', 'refunded'];

/** 换货单占可退余量的状态（与 ExchangeService 同款；换货与退货共享同一可退余量） */
const EXCHANGE_COUNTED_STATUSES: readonly ExchangeStatus[] = ['requested', 'approved', 'received', 'exchanged'];

@Injectable()
export class RmaService {
  private readonly ledger: AccountingService;

  constructor(private readonly db: DatabasePort) {
    this.ledger = new AccountingService(db);
  }

  listRmas(params: PageQueryParams) {
    return this.db.listRmas(params);
  }

  async findRma(id: string): Promise<Rma> {
    const found = await this.db.findRma(id);
    if (!found) throw new DomainError('NOT_FOUND', `退货单 ${id} 不存在`, 404);
    return found;
  }

  /**
   * 建单校验：订单存在且已履约（fulfilled，现有口径无 completed）且已送达
   * （有发货单时须至少一张 delivered；无发货单的历史直达履约单兼容放行）；
   * SKU 在该单里；数量不超过可退余量（requested 起即占额，退货与换货共享）。
   * 退款金额由服务端按行单价 × 数量算，客户端不传金额；可退余量 = 行数量 − 已占余量。
   */
  async createRma(input: CreateRmaRequest): Promise<Rma> {
    return this.db.runInTransaction(async (tx) => {
      const order = await tx.findOrder(input.orderId);
      if (!order) throw new DomainError('NOT_FOUND', `订单 ${input.orderId} 不存在`, 404);
      if (order.status !== 'fulfilled') {
        throw new DomainError(
          'INVALID_STATE',
          `订单 ${order.orderNo} 还没履约发货，不能退货：请先完成发货并确认送达，再回来建退货单`,
          409,
        );
      }
      await this.assertDelivered(tx, order.id, order.orderNo);
      const line = order.lines.find((l) => l.skuId === input.skuId);
      if (!line) {
        throw new DomainError('INVALID_STATE', `订单 ${order.orderNo} 里没有该 SKU`, 400);
      }
      const remaining = await this.remainingQty(tx, order.id, input.skuId, line.quantity);
      if (input.quantity > remaining) {
        throw new DomainError(
          'RETURN_QUANTITY_EXCEEDED',
          `退货数量超过可退余量：该商品订单共 ${line.quantity} 件，最多还能退 ${Math.max(remaining, 0)} 件，请把退货数量改到 ${Math.max(remaining, 0)} 件以内再提交（已有待审核的退货/换货单也占余量，可先取消不需要的单据再申请）`,
          409,
        );
      }
      const rma: Rma = {
        id: randomUUID(),
        tenantId: TENANT_ID,
        rmaNo: await nextDocNo('RMA', (p) => tx.listRmas(p), (r) => r.rmaNo),
        orderId: order.id,
        skuId: input.skuId,
        quantity: input.quantity,
        reason: input.reason,
        status: 'requested',
        refundAmount: multiplyMoney(line.unitPrice, input.quantity),
        rejectReason: null,
        createdAt: new Date().toISOString(),
        receivedAt: null,
      };
      await tx.saveRma(rma);
      return rma;
    });
  }

  /**
   * 审核：通过前按同一口径复查可退余量（排除本单后，累计仍不得超订单量），
   * 防并发建单或存量脏数据绕过建单校验；超量拦截并引导先处理其他单据。
   */
  async approveRma(id: string): Promise<Rma> {
    return this.db.runInTransaction(async (tx) => {
      const rma = await tx.findRma(id);
      if (!rma) throw new DomainError('NOT_FOUND', `退货单 ${id} 不存在`, 404);
      assertRmaTransition(rma.status, 'approved');
      const order = await tx.findOrder(rma.orderId);
      const line = order?.lines.find((l) => l.skuId === rma.skuId);
      if (!order || !line) {
        throw new DomainError(
          'INVALID_STATE',
          `退货单 ${rma.rmaNo} 对应的订单或商品行不存在，不能审核：请先核对原订单，再决定驳回本单`,
          409,
        );
      }
      const remainingForThis = await this.remainingQty(tx, order.id, rma.skuId, line.quantity, rma.id);
      if (rma.quantity > remainingForThis) {
        throw new DomainError(
          'RETURN_QUANTITY_EXCEEDED',
          `退货数量超过可退余量：该商品订单共 ${line.quantity} 件，扣除其他退货/换货单后最多还能退 ${Math.max(remainingForThis, 0)} 件，本单 ${rma.quantity} 件无法审核通过，请先取消或驳回多余的退货/换货单，或驳回本单让客户按 ${Math.max(remainingForThis, 0)} 件以内重新申请`,
          409,
        );
      }
      rma.status = 'approved';
      await tx.saveRma(rma);
      return rma;
    });
  }

  /** 拒绝：原因必填（无原因 400），落库到 rejectReason；只允许 requested → rejected */
  async rejectRma(id: string, reason: string): Promise<Rma> {
    const rma = await this.requireRma(id);
    if (!reason?.trim()) {
      throw new DomainError('INVALID_STATE', '拒绝原因不能为空', 400);
    }
    assertRmaTransition(rma.status, 'rejected');
    rma.status = 'rejected';
    rma.rejectReason = reason.trim();
    await this.db.saveRma(rma);
    return rma;
  }

  /**
   * 确认收货（入库）：库存回补到该 SKU 最早批次（复用采购入库的找批次逻辑），
   * 无批次则新建一批次（batchCode 取退货单号）；退货无到期日入参，新建批次效期为
   * null（无期限），合并既有批次不改其效期；记 receivedAt；整单同一事务。
   */
  async receiveRma(id: string): Promise<Rma> {
    return this.db.runInTransaction(async (tx) => {
      const rma = await tx.findRma(id);
      if (!rma) throw new DomainError('NOT_FOUND', `退货单 ${id} 不存在`, 404);
      assertRmaTransition(rma.status, 'received');
      const lot = await tx.findLotBySku(rma.skuId);
      if (lot) {
        lot.availableQty += rma.quantity;
        lot.totalQty += rma.quantity;
        await tx.saveLot(lot);
      } else {
        await tx.saveLot({
          id: randomUUID(),
          tenantId: TENANT_ID,
          skuId: rma.skuId,
          batchCode: rma.rmaNo,
          location: await resolveDefaultLocationCode(tx, DEFAULT_LOCATION),
          availableQty: rma.quantity,
          reservedQty: 0,
          totalQty: rma.quantity,
          expiryDate: null,
          // 退货回补新批次未编货位，3D 展示时前端派生占位
          shelfPosition: null,
        });
      }
      rma.status = 'received';
      rma.receivedAt = new Date().toISOString();
      await tx.saveRma(rma);
      // 总账：成本冲回（借库存商品 / 贷主营业务成本），无成本价不生成
      await this.ledger.postRmaReceived(tx, rma);
      return rma;
    });
  }

  /** 确认退款：只改状态，不接真实支付；总账收入冲回与改状态同事务 */
  async refundRma(id: string): Promise<Rma> {
    return this.db.runInTransaction(async (tx) => {
      const rma = await tx.findRma(id);
      if (!rma) throw new DomainError('NOT_FOUND', `退货单 ${id} 不存在`, 404);
      assertRmaTransition(rma.status, 'refunded');
      rma.status = 'refunded';
      await tx.saveRma(rma);
      await this.ledger.postRmaRefund(tx, rma);
      return rma;
    });
  }

  async cancelRma(id: string): Promise<Rma> {
    const rma = await this.requireRma(id);
    assertRmaTransition(rma.status, 'cancelled');
    rma.status = 'cancelled';
    await this.db.saveRma(rma);
    return rma;
  }

  /**
   * 可退余量 = 订单行数量 − 退货已占 − 换货已占（requested 起占额，
   * rejected / cancelled 释放）；excludeRmaId 供审核复查时排除本单自身。
   */
  private async remainingQty(
    db: DatabasePort,
    orderId: string,
    skuId: string,
    lineQty: number,
    excludeRmaId?: string,
  ): Promise<number> {
    const used = (await this.collectAllRmas(db))
      .filter(
        (r) =>
          r.id !== excludeRmaId &&
          r.orderId === orderId &&
          r.skuId === skuId &&
          COUNTED_STATUSES.includes(r.status),
      )
      .reduce((n, r) => n + r.quantity, 0);
    const usedByExchanges = (await this.collectAllExchanges(db))
      .filter(
        (e) => e.orderId === orderId && e.returnSkuId === skuId && EXCHANGE_COUNTED_STATUSES.includes(e.status),
      )
      .reduce((n, e) => n + e.returnQty, 0);
    return lineQty - used - usedByExchanges;
  }

  /**
   * 退货限已送达：订单有未取消发货单时，须至少一张已送达（delivered）；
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
        `订单 ${orderNo} 尚未送达，送达后才能退货：请先在发货单里确认送达，再回来建退货单`,
        409,
      );
    }
  }

  /** 余量校验用：分页循环拉全量退货单 */
  private async collectAllRmas(db: DatabasePort): Promise<Rma[]> {
    const all: Rma[] = [];
    let page = 1;
    for (;;) {
      const result = await db.listRmas({ page, pageSize: 200 });
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }

  /** 余量校验用：分页循环拉全量换货单（第 8 批；换货与退货共享同一可退余量） */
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

  private async requireRma(id: string): Promise<Rma> {
    const rma = await this.db.findRma(id);
    if (!rma) throw new DomainError('NOT_FOUND', `退货单 ${id} 不存在`, 404);
    return rma;
  }
}
