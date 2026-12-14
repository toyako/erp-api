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
  UpdatePurchaseOrderRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { assertPurchaseTransition } from '../domain/purchase-state';
import { resolveUnitPrice } from '../domain/pricing';
import { resolveDefaultLocationCode } from '../domain/warehouse-location';
import { TENANT_ID } from '../domain/tenant';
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

      const { lines, total } = await this.buildLines(tx, input.lines);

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
      // 状态机含入库作废回落边（partially_received -> approved），审核不能借此直达：仅 submitted 可审
      if (order.status !== 'submitted') {
        throw new DomainError('INVALID_STATE', `采购订单状态 ${order.status} 不允许迁移到 approved`, 409);
      }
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
   * 驳回回草稿：仅 rejected -> draft（状态机回退边）；rejectReason 保留不清，
   * 回草稿后仍可查驳回原因，修改后可重新提交走审核。
   */
  async returnPurchaseOrderToDraft(id: string): Promise<PurchaseOrder> {
    return this.db.runInTransaction(async (tx) => {
      const order = await this.requirePurchaseOrder(id, tx);
      if (order.status === 'draft') {
        throw new DomainError('INVALID_STATE', `采购单 ${order.orderNo} 已是草稿，可直接编辑`, 409);
      }
      if (order.status !== 'rejected') {
        throw new DomainError(
          'INVALID_STATE',
          `采购单 ${order.orderNo} 状态 ${order.status} 不可回草稿，仅已驳回的采购单可回草稿修改`,
          409,
        );
      }
      assertPurchaseTransition(order.status, 'draft');
      order.status = 'draft';
      await tx.savePurchaseOrder(order);
      return order;
    });
  }

  /**
   * 草稿编辑（PATCH 带 supplierId / lines）：draft 直接改；rejected 带编辑字段
   * 视为回草稿并同事务应用编辑（contracts 的 status 枚举暂不含 draft，
   * 这是 PATCH 回草稿的现行入口）；其余状态带编辑字段拦截引导。
   * 改行时同 SKU 合并、按建单口径重算行价与总额，rejectReason 保留不清。
   */
  async updatePurchaseOrderDraft(
    id: string,
    input: Pick<UpdatePurchaseOrderRequest, 'supplierId' | 'lines'>,
  ): Promise<PurchaseOrder> {
    return this.db.runInTransaction(async (tx) => {
      const order = await this.requirePurchaseOrder(id, tx);
      if (order.status !== 'draft' && order.status !== 'rejected') {
        throw new DomainError(
          'INVALID_STATE',
          `采购单 ${order.orderNo} 状态 ${order.status} 不可编辑，仅草稿可编辑；已驳回的采购单可回草稿后编辑`,
          409,
        );
      }
      if (input.supplierId !== undefined) {
        const supplier = await tx.findSupplier(input.supplierId);
        if (!supplier) throw new DomainError('NOT_FOUND', `供应商 ${input.supplierId} 不存在`, 404);
        order.supplierId = supplier.id;
      }
      if (input.lines !== undefined) {
        const built = await this.buildLines(tx, input.lines, order.lines);
        order.lines = built.lines;
        order.total = built.total;
      }
      if (order.status === 'rejected') {
        assertPurchaseTransition(order.status, 'draft');
        order.status = 'draft';
      }
      await tx.savePurchaseOrder(order);
      return order;
    });
  }

  /**
   * 入库：lines 缺省 = 整单收完（老行为）；传 lines = 按行收指定数量。
   * 每行收到的数量加进批次（无批次新建，batchCode 用采购单号）；行上 expiryDate /
   * shelfPosition 落到新建批次，合并既有批次时既有为空才补上、既有非空不覆盖
   * （效期与货位均以首次入库为准，改货位走 PATCH /inventory/lots/:id）；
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

      // 剩余量按 SKU 聚合：建单已合并同 SKU 行，存量同 SKU 多行单也按聚合口径收，
      // 每个 SKU 只入一次库、只建一行入库单明细，避免双倍入库
      const remainingBySku = new Map<string, number>();
      for (const line of order.lines) {
        remainingBySku.set(
          line.skuId,
          (remainingBySku.get(line.skuId) ?? 0) + Math.max(0, line.quantity - line.receivedQty),
        );
      }
      // 本次要收的行：缺省为全部行收剩余量；传了则逐行校验
      const wanted = new Map<string, number>();
      // 行上到期日按 SKU 收：同一 SKU 多行时取第一个非空值（合并进同一批次只能落一个效期）
      const expiryBySku = new Map<string, string>();
      // 行上货位同口径：同一 SKU 多行取第一个非空货位
      const shelfBySku = new Map<string, { aisle: number; bay: number; level: number }>();
      if (input.lines) {
        for (const item of input.lines) {
          if (!remainingBySku.has(item.skuId)) {
            throw new DomainError('INVALID_STATE', `采购单里没有该 SKU 的行`, 400);
          }
          const remaining = remainingBySku.get(item.skuId) ?? 0;
          // 同一 SKU 在 body 里出现多次时按累计量校验，不能只按单条校验
          const accumulated = (wanted.get(item.skuId) ?? 0) + item.quantity;
          if (accumulated > remaining) {
            throw new DomainError('CONFLICT', `SKU ${item.skuId} 本次入库 ${accumulated} 件超过剩余 ${remaining} 件`, 409);
          }
          wanted.set(item.skuId, accumulated);
          if (item.expiryDate && !expiryBySku.has(item.skuId)) {
            expiryBySku.set(item.skuId, item.expiryDate);
          }
          if (item.shelfPosition && !shelfBySku.has(item.skuId)) {
            shelfBySku.set(item.skuId, item.shelfPosition);
          }
        }
      } else {
        for (const [skuId, remaining] of remainingBySku) {
          if (remaining > 0) wanted.set(skuId, remaining);
        }
      }
      if (wanted.size === 0) {
        throw new DomainError('INVALID_STATE', '没有可入库的行（已全部收满）', 409);
      }

      const receiptLines: GoodsReceipt['lines'] = [];
      // 按采购行首次出现顺序逐 SKU 入库（行顺序稳定，存量同 SKU 多行只处理一次）
      const skuOrder = [...new Set(order.lines.map((l) => l.skuId))];
      for (const skuId of skuOrder) {
        const qty = wanted.get(skuId);
        if (!qty) continue;
        const lot = await tx.findLotBySku(skuId);
        const expiryDate = expiryBySku.get(skuId) ?? null;
        const shelfPosition = shelfBySku.get(skuId) ?? null;
        let batchCode: string;
        if (lot) {
          lot.availableQty += qty;
          lot.totalQty += qty;
          // 合并既有批次：既有无期限且本次带了效期才补上；既有非空不覆盖
          if (!lot.expiryDate && expiryDate) lot.expiryDate = expiryDate;
          // 货位同口径：既有未编货位且本次带了货位才补上；既有非空不覆盖
          if (!lot.shelfPosition && shelfPosition) lot.shelfPosition = shelfPosition;
          await tx.saveLot(lot);
          batchCode = lot.batchCode;
        } else {
          batchCode = order.orderNo;
          await tx.saveLot({
            id: randomUUID(),
            tenantId: TENANT_ID,
            skuId,
            batchCode,
            location: await resolveDefaultLocationCode(tx, DEFAULT_LOCATION),
            availableQty: qty,
            reservedQty: 0,
            totalQty: qty,
            expiryDate,
            shelfPosition,
          });
        }
        // receivedQty 分摊回该 SKU 的采购行（合并行只有一行；存量多行逐行填满）
        let toDistribute = qty;
        for (const line of order.lines) {
          if (line.skuId !== skuId || toDistribute <= 0) continue;
          const add = Math.min(toDistribute, Math.max(0, line.quantity - line.receivedQty));
          line.receivedQty += add;
          toDistribute -= add;
        }
        receiptLines.push({ id: randomUUID(), skuId, quantity: qty, batchCode });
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
        status: 'posted',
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

  /**
   * 取消：同事务终止在途审批实例（置 cancelled）。
   * 已有 posted 入库单（部分/全部入库）不可直接取消——库存与应付还挂在入库单上，
   * 须先作废入库单回滚后再取消；无入库（或入库单已全部作废）的取消不变。
   */
  async cancelPurchaseOrder(id: string): Promise<PurchaseOrder> {
    return this.db.runInTransaction(async (tx) => {
      const order = await this.requirePurchaseOrder(id, tx);
      if (order.status !== 'cancelled' && order.status !== 'rejected') {
        const posted = (await this.receiptsForOrder(tx, order.id)).filter(
          (r) => (r.status ?? 'posted') === 'posted',
        );
        if (posted.length > 0) {
          throw new DomainError(
            'DOCUMENT_NOT_CANCELLABLE',
            `采购单已有入库记录，请先作废入库单再取消（未作废入库单：${posted.map((r) => r.receiptNo).join('、')}）`,
            409,
          );
        }
      }
      assertPurchaseTransition(order.status, 'cancelled');
      order.status = 'cancelled';
      await tx.savePurchaseOrder(order);
      await this.approvals.cancelPending(tx, 'purchase_order', order.id);
      return order;
    });
  }

  /**
   * 入库单作废（PATCH /purchase/receipts/:id { status: 'voided' }）：
   * ①已作废不可重复作废；②批次可用量小于入库量（已被占用/出库）不可作废，
   * 引导先释放占用或处理出库；③采购单已有付款核销不可作废，引导先作废付款单。
   * 通过则同事务回退批次数量与采购行 receivedQty、入库单置 voided、采购单状态
   * 按剩余入库量回落（全作废 -> approved，部分 -> partially_received），
   * 入库自动凭证（借库存/贷应付）按来源红冲，总账应付随之减少。
   * 存量入库单 status 缺省 posted，行为不变。
   */
  async voidGoodsReceipt(id: string, actor = 'system'): Promise<GoodsReceipt> {
    return this.db.runInTransaction(async (tx) => {
      const receipt = await tx.findReceipt(id);
      if (!receipt) throw new DomainError('NOT_FOUND', `入库单 ${id} 不存在`, 404);
      if ((receipt.status ?? 'posted') === 'voided') {
        throw new DomainError(
          'RECEIPT_NOT_VOIDABLE',
          `入库单 ${receipt.receiptNo} 已作废，不可重复作废`,
          409,
        );
      }
      const order = await this.requirePurchaseOrder(receipt.purchaseOrderId, tx);

      // ② 按批次聚合入库量，先全部校验可用量再动库存（任一批次不够整单不作废）
      const qtyByLot = new Map<string, { lot: Awaited<ReturnType<DatabasePort['findLot']>>; qty: number; batchCode: string }>();
      const qtyBySku = new Map<string, number>();
      for (const line of receipt.lines) {
        qtyBySku.set(line.skuId, (qtyBySku.get(line.skuId) ?? 0) + line.quantity);
        const lots = await tx.listLotsBySku(line.skuId);
        const lot = lots.find((l) => l.batchCode === line.batchCode) ?? null;
        const key = lot?.id ?? `missing:${line.skuId}:${line.batchCode}`;
        const entry = qtyByLot.get(key) ?? { lot, qty: 0, batchCode: line.batchCode };
        entry.qty += line.quantity;
        qtyByLot.set(key, entry);
      }
      for (const { lot, qty, batchCode } of qtyByLot.values()) {
        const available = lot?.availableQty ?? 0;
        if (!lot || available < qty) {
          throw new DomainError(
            'RECEIPT_NOT_VOIDABLE',
            `入库单 ${receipt.receiptNo} 批次 ${batchCode} 可用量 ${available} 件小于入库量 ${qty} 件，库存已被占用或出库，请先释放占用或处理出库后再作废入库单`,
            409,
          );
        }
      }

      // ③ 已有付款核销：应付已被付款冲抵，先作废付款单解除核销
      const allocated = await this.paymentAllocatedForOrder(tx, order.id);
      if (allocated > 0) {
        throw new DomainError(
          'RECEIPT_NOT_VOIDABLE',
          `采购单 ${order.orderNo} 已有付款核销 ¥${(allocated / 100).toFixed(2)}，请先作废付款单解除核销后再作废入库单`,
          409,
        );
      }

      for (const { lot, qty } of qtyByLot.values()) {
        if (!lot) continue;
        lot.availableQty -= qty;
        lot.totalQty -= qty;
        await tx.saveLot(lot);
      }
      for (const [skuId, qty] of qtyBySku) {
        let toDeduct = qty;
        for (const line of order.lines) {
          if (line.skuId !== skuId || toDeduct <= 0) continue;
          const deduct = Math.min(toDeduct, line.receivedQty);
          line.receivedQty -= deduct;
          toDeduct -= deduct;
        }
      }
      if (order.status === 'received' || order.status === 'partially_received' || order.status === 'approved') {
        const anyReceived = order.lines.some((l) => l.receivedQty > 0);
        const allReceived = order.lines.every((l) => l.receivedQty >= l.quantity);
        const next = allReceived ? 'received' : anyReceived ? 'partially_received' : 'approved';
        if (next !== order.status) {
          // received/partially_received 的回落边已在状态机扩展中；approved 不应回落到更前状态
          if (order.status !== 'approved') assertPurchaseTransition(order.status, next);
          order.status = next;
        }
      }
      await tx.savePurchaseOrder(order);

      receipt.status = 'voided';
      await tx.saveReceipt(receipt);
      // 总账：红冲入库自动凭证（借库存商品 / 贷应付账款），应付随之减少；
      // 存量旧单无凭证时 reverseBySource 静默跳过，不拦作废
      await this.ledger.reverseBySource(tx, 'purchase_receipt', receipt.id, 'receive', actor);
      return receipt;
    });
  }

  /**
   * 建行（建单与草稿编辑共用）：同 SKU 多行先合并为一行（数量相加，
   * 按首次出现顺序稳定排序），再按合并后数量定价（阶梯价按量取档口径不变）；
   * 编辑时同 SKU 行保留原行 id。
   */
  private async buildLines(
    tx: DatabasePort,
    inputLines: readonly { skuId: string; quantity: number }[],
    existingLines: readonly PurchaseOrderLine[] = [],
  ): Promise<{ lines: PurchaseOrderLine[]; total: PurchaseOrder['total'] }> {
    const merged = new Map<string, number>();
    for (const item of inputLines) {
      merged.set(item.skuId, (merged.get(item.skuId) ?? 0) + item.quantity);
    }
    const lines: PurchaseOrderLine[] = [];
    let total = zeroMoney();
    for (const [skuId, quantity] of merged) {
      const sku = await tx.findSku(skuId);
      if (!sku) throw new DomainError('NOT_FOUND', `SKU ${skuId} 不存在`, 404);
      /** 行价按量取档：先查阶梯价，无档回落 PriceList 现行价 */
      const { price } = await resolveUnitPrice(tx, sku.id, quantity);
      total = addMoney(total, multiplyMoney(price, quantity));
      lines.push({
        id: existingLines.find((l) => l.skuId === sku.id)?.id ?? randomUUID(),
        skuId: sku.id,
        quantity,
        receivedQty: 0,
        unitPrice: price,
      });
    }
    return { lines, total };
  }

  /** 分页拉全量该采购单的入库单（取消拦截判定用） */
  private async receiptsForOrder(tx: DatabasePort, purchaseOrderId: string): Promise<GoodsReceipt[]> {
    const all: GoodsReceipt[] = [];
    let page = 1;
    for (;;) {
      const result = await tx.listReceipts({ page, pageSize: 200 }, { purchaseOrderId });
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }

  /** 该采购单付款核销总额（分）：入库作废前判定应付是否已被付款冲抵 */
  private async paymentAllocatedForOrder(tx: DatabasePort, purchaseOrderId: string): Promise<number> {
    let sum = 0;
    let page = 1;
    for (;;) {
      const result = await tx.listAllocations(
        { page, pageSize: 200 },
        { orderId: purchaseOrderId, docType: 'payment' },
      );
      for (const allocation of result.items) sum += allocation.amount.amount;
      if (page * 200 >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return sum;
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
