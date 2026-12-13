import { Injectable } from '@nestjs/common';
import { addMoney, multiplyMoney, zeroMoney } from '../domain/money';
import { randomUUID } from 'node:crypto';
import { DEFAULT_LOCATION } from '@erp/contracts';
import type {
  CreatePurchaseOrderRequest,
  GoodsReceipt,
  PageQueryParams,
  PurchaseOrder,
  PurchaseOrderLine,
  ReceivePurchaseOrderRequest,
  Role,
} from '@erp/contracts';
import { DatabasePort, DomainError } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { assertPurchaseTransition } from '../domain/purchase-state';
import { resolveUnitPrice } from '../domain/pricing';
import { resolveDefaultLocationCode } from '../domain/warehouse-location';
import { TENANT_ID } from './sales.service';
import { AccountingService } from './accounting.service';
import { ApprovalService, type ApprovalActor } from './approval.service';

@Injectable()
export class PurchaseService {
  private readonly approvals: ApprovalService;
  private readonly ledger: AccountingService;

  constructor(private readonly db: DatabasePort) {
    this.approvals = new ApprovalService(db);
    this.ledger = new AccountingService(db);
  }

  listPurchaseOrders(params: PageQueryParams) {
    return this.db.listPurchaseOrders(params);
  }

  listReceipts(params: PageQueryParams, purchaseOrderId?: string) {
    return this.db.listReceipts(params, purchaseOrderId ? { purchaseOrderId } : undefined);
  }

  findReceipt(id: string) {
    return this.db.findReceipt(id);
  }

  /** 金额只由服务端按价格表计算，请求体不含任何金额字段；建单不碰库存 */
  async createPurchaseOrder(input: CreatePurchaseOrderRequest): Promise<PurchaseOrder> {
    return this.db.runInTransaction(async (tx) => {
      const supplier = await tx.findSupplier(input.supplierId);
      if (!supplier) throw new DomainError('NOT_FOUND', `供应商 ${input.supplierId} 不存在`, 404);

      const lines: PurchaseOrderLine[] = [];
      let total = zeroMoney();

      for (const item of input.lines) {
        const sku = await tx.findSku(item.skuId);
        if (!sku) throw new DomainError('NOT_FOUND', `SKU ${item.skuId} 不存在`, 404);

        /** 行价按量取档：先查阶梯价，无档回落 PriceList 现行价 */
        const { price } = await resolveUnitPrice(tx, sku.id, item.quantity);

        total = addMoney(total, multiplyMoney(price, item.quantity));
        lines.push({
          id: randomUUID(),
          skuId: sku.id,
          quantity: item.quantity,
          receivedQty: 0,
          unitPrice: price,
        });
      }

      const order: PurchaseOrder = {
        id: randomUUID(),
        tenantId: TENANT_ID,
        orderNo: await nextDocNo('PO', (p) => tx.listPurchaseOrders(p), (o) => o.orderNo),
        supplierId: supplier.id,
        status: 'draft',
        lines,
        total,
        rejectReason: null,
        createdAt: new Date().toISOString(),
      };
      await tx.savePurchaseOrder(order);
      return order;
    });
  }

  /** 提交：draft → submitted；命中审批规则时同事务生成审批实例（未命中无实例） */
  async submitPurchaseOrder(id: string): Promise<PurchaseOrder> {
    return this.db.runInTransaction(async (tx) => {
      const order = await this.requirePurchaseOrder(id, tx);
      assertPurchaseTransition(order.status, 'submitted');
      order.status = 'submitted';
      await tx.savePurchaseOrder(order);
      await this.approvals.ensureInstance(tx, 'purchase_order', order.id, order.orderNo, order.total);
      return order;
    });
  }

  /**
   * 审核通过：只允许 submitted → approved。
   * 命中审批规则（提交时已建实例；存量 submitted 单无实例时懒建）→ 走审批引擎逐级审，
   * 未到末级返回仍 submitted 的订单，末级通过才置 approved；未命中 → 原直达 approved。
   * 签名兼容旧调用 (id, roles)；actor 缺省 username 取 roles[0] ?? 'system'，
   * controller 传真实 username 与审批意见 comment。
   */
  async approvePurchaseOrder(
    id: string,
    roles: string[] = [],
    actor?: ApprovalActor,
    comment?: string,
  ): Promise<PurchaseOrder> {
    // 存量 submitted 单懒建实例须先独立落库：若在主事务内建、随后 act 403 抛错，
    // 实例会随回滚消失，管理员在待我审批里看不到这张单。
    const existing = await this.requirePurchaseOrder(id);
    if (existing.status === 'submitted') {
      await this.db.runInTransaction((tx) =>
        this.approvals.ensureInstance(tx, 'purchase_order', existing.id, existing.orderNo, existing.total),
      );
    }
    return this.db.runInTransaction(async (tx) => {
      const order = await this.requirePurchaseOrder(id, tx);
      assertPurchaseTransition(order.status, 'approved');
      const instance =
        (await tx.findPendingApprovalInstance('purchase_order', order.id)) ??
        (await this.approvals.ensureInstance(tx, 'purchase_order', order.id, order.orderNo, order.total));
      if (!instance) {
        order.status = 'approved';
        await tx.savePurchaseOrder(order);
        return order;
      }
      await this.approvals.act(tx, instance.id, resolveActor(roles, actor), {
        status: 'approved',
        ...(comment ? { comment } : {}),
      });
      return this.requirePurchaseOrder(id, tx);
    });
  }

  /**
   * 驳回：原因必填（无原因 400），落库到 rejectReason；只允许 submitted → rejected。
   * 有在途审批实例时走引擎驳回（须当前级审批人，记录落库）；无实例走原逻辑。
   */
  async rejectPurchaseOrder(
    id: string,
    reason: string,
    actor?: ApprovalActor,
  ): Promise<PurchaseOrder> {
    if (!reason?.trim()) {
      throw new DomainError('INVALID_STATE', '驳回原因不能为空', 400);
    }
    return this.db.runInTransaction(async (tx) => {
      const order = await this.requirePurchaseOrder(id, tx);
      assertPurchaseTransition(order.status, 'rejected');
      const instance = await tx.findPendingApprovalInstance('purchase_order', order.id);
      if (instance) {
        await this.approvals.act(tx, instance.id, resolveActor(actor?.roles ?? [], actor), {
          status: 'rejected',
          comment: reason.trim(),
        });
        return this.requirePurchaseOrder(id, tx);
      }
      order.status = 'rejected';
      order.rejectReason = reason.trim();
      await tx.savePurchaseOrder(order);
      return order;
    });
  }

  /**
   * 入库：lines 缺省 = 整单收完（老行为）；传 lines = 按行收指定数量。
   * 每行收到的数量加进批次（无批次新建，batchCode 用采购单号）；行上 expiryDate
   * 落到新建批次，合并既有批次时既有无期限才补上、既有非空不覆盖（效期以首次入库为准）；
   * receivedQty 累加；
   * 全部行收满 → received，否则 → partially_received；每次入库建一张入库单；同一事务。
   * （入参只要 lines：采购单 id 走第一个参数；contracts 的 ReceivePurchaseOrderRequest
   * 另带 purchaseOrderId，那是 POST /purchase/receipts 的 body 形，service 不用它。）
   */
  async receivePurchaseOrder(
    id: string,
    input: Omit<ReceivePurchaseOrderRequest, 'purchaseOrderId'> = {},
  ): Promise<{ order: PurchaseOrder; receipt: GoodsReceipt }> {
    return this.db.runInTransaction(async (tx) => {
      const order = await tx.findPurchaseOrder(id);
      if (!order) throw new DomainError('NOT_FOUND', `采购订单 ${id} 不存在`, 404);
      if (order.status !== 'approved' && order.status !== 'partially_received') {
        throw new DomainError('INVALID_STATE', `采购订单状态 ${order.status} 不允许入库`, 409);
      }

      // 本次要收的行：缺省为全部行收剩余量；传了则逐行校验
      const wanted = new Map<string, number>();
      // 行上到期日按 SKU 收：同一 SKU 多行时取第一个非空值（合并进同一批次只能落一个效期）
      const expiryBySku = new Map<string, string>();
      if (input.lines) {
        for (const item of input.lines) {
          const line = order.lines.find((l) => l.skuId === item.skuId);
          if (!line) throw new DomainError('INVALID_STATE', `采购单里没有该 SKU 的行`, 400);
          const remaining = line.quantity - line.receivedQty;
          // 同一 SKU 在 body 里出现多次时按累计量校验，不能只按单条校验
          const accumulated = (wanted.get(item.skuId) ?? 0) + item.quantity;
          if (accumulated > remaining) {
            throw new DomainError('CONFLICT', `SKU ${item.skuId} 本次入库 ${accumulated} 件超过剩余 ${remaining} 件`, 409);
          }
          wanted.set(item.skuId, accumulated);
          if (item.expiryDate && !expiryBySku.has(item.skuId)) {
            expiryBySku.set(item.skuId, item.expiryDate);
          }
        }
      } else {
        for (const line of order.lines) {
          const remaining = line.quantity - line.receivedQty;
          if (remaining > 0) wanted.set(line.skuId, remaining);
        }
      }
      if (wanted.size === 0) {
        throw new DomainError('INVALID_STATE', '没有可入库的行（已全部收满）', 409);
      }

      const receiptLines: GoodsReceipt['lines'] = [];
      for (const line of order.lines) {
        const qty = wanted.get(line.skuId);
        if (!qty) continue;
        const lot = await tx.findLotBySku(line.skuId);
        const expiryDate = expiryBySku.get(line.skuId) ?? null;
        let batchCode: string;
        if (lot) {
          lot.availableQty += qty;
          lot.totalQty += qty;
          // 合并既有批次：既有无期限且本次带了效期才补上；既有非空不覆盖
          if (!lot.expiryDate && expiryDate) lot.expiryDate = expiryDate;
          await tx.saveLot(lot);
          batchCode = lot.batchCode;
        } else {
          batchCode = order.orderNo;
          await tx.saveLot({
            id: randomUUID(),
            tenantId: TENANT_ID,
            skuId: line.skuId,
            batchCode,
            location: await resolveDefaultLocationCode(tx, DEFAULT_LOCATION),
            availableQty: qty,
            reservedQty: 0,
            totalQty: qty,
            expiryDate,
          });
        }
        line.receivedQty += qty;
        receiptLines.push({ id: randomUUID(), skuId: line.skuId, quantity: qty, batchCode });
      }

      const allReceived = order.lines.every((l) => l.receivedQty >= l.quantity);
      order.status = allReceived ? 'received' : 'partially_received';
      await tx.savePurchaseOrder(order);

      const now = new Date().toISOString();
      const receipt: GoodsReceipt = {
        id: randomUUID(),
        tenantId: TENANT_ID,
        receiptNo: await nextDocNo('GRN', (p) => tx.listReceipts(p), (r) => r.receiptNo),
        purchaseOrderId: order.id,
        orderNo: order.orderNo,
        lines: receiptLines,
        receivedAt: now,
        createdAt: now,
      };
      await tx.saveReceipt(receipt);
      // 总账：借库存商品 / 贷应付账款，同事务生成（分批入库每次一张）
      await this.ledger.postPurchaseReceipt(tx, receipt, order);
      return { order, receipt };
    });
  }

  /** 取消：同事务终止在途审批实例（置 cancelled） */
  async cancelPurchaseOrder(id: string): Promise<PurchaseOrder> {
    return this.db.runInTransaction(async (tx) => {
      const order = await this.requirePurchaseOrder(id, tx);
      assertPurchaseTransition(order.status, 'cancelled');
      order.status = 'cancelled';
      await tx.savePurchaseOrder(order);
      await this.approvals.cancelPending(tx, 'purchase_order', order.id);
      return order;
    });
  }

  private async requirePurchaseOrder(id: string, db: DatabasePort = this.db): Promise<PurchaseOrder> {
    const order = await db.findPurchaseOrder(id);
    if (!order) throw new DomainError('NOT_FOUND', `采购订单 ${id} 不存在`, 404);
    return order;
  }
}

/** 旧签名 (id, roles) 的 actor 兜底：username 取 roles[0] ?? 'system'，controller 传真实 actor 时以其为准 */
function resolveActor(roles: string[], actor?: ApprovalActor): ApprovalActor {
  if (actor) return actor;
  return { username: roles[0] ?? 'system', roles: roles as Role[] };
}
