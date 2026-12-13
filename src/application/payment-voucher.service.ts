import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  Allocation,
  CreatePaymentVoucherRequest,
  PageQueryParams,
  PaymentVoucher,
  PurchaseOrder,
  UpdatePaymentVoucherRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { allocatedSum, remainingDue } from '../domain/finance';
import { assertPaymentVoucherTransition } from '../domain/payment-voucher-state';
import { TENANT_ID } from '../domain/tenant';
import { AccountingService } from './accounting.service';
import { ApprovalService, type ApprovalActor } from './approval.service';

/**
 * 采购订单可核销的状态：已提交 / 已审核 / 部分入库 / 已入库。
 * 草稿未提交不是有效承诺、已驳回 / 已取消不可核销。
 * 采购订单没有已付款状态，核销只算金额，不推订单状态。
 */
const ALLOCATABLE_PURCHASE_STATUSES: readonly PurchaseOrder['status'][] = [
  'submitted',
  'approved',
  'partially_received',
  'received',
];

@Injectable()
export class PaymentVoucherService {
  private readonly approvals: ApprovalService;
  private readonly ledger: AccountingService;

  constructor(private readonly db: DatabasePort) {
    this.approvals = new ApprovalService(db);
    this.ledger = new AccountingService(db);
  }

  async listPaymentVouchers(params: PageQueryParams): Promise<Page<PaymentVoucher>> {
    const page = await this.db.listPaymentVouchers(params);
    return {
      ...page,
      items: await Promise.all(page.items.map((v) => this.withAllocated(this.db, v))),
    };
  }

  async findPaymentVoucher(id: string): Promise<PaymentVoucher> {
    return this.withAllocated(this.db, await this.requirePaymentVoucher(id));
  }

  /**
   * 嵌套读端点 GET /finance/payments/:id/allocations：先验单据存在（404），
   * 再按 docId + docType 过滤核销记录；createdAt 升序（先核销的在前），与收款单同款。
   */
  async listAllocations(id: string, params: PageQueryParams): Promise<Page<Allocation>> {
    await this.requirePaymentVoucher(id);
    return this.db.listAllocations(params, { docId: id, docType: 'payment', order: 'asc' });
  }

  /**
   * 建付款单：预付（无 purchaseOrderId）时 supplierId 必填（schema superRefine 已挡，
   * service 再验一次）；有采购单时采购单须存在、金额 > 0（Zod 已保证）、币种与采购单一致；
   * supplierId 为空时取采购单的供应商；单号 PY-。
   */
  async createPaymentVoucher(input: CreatePaymentVoucherRequest): Promise<PaymentVoucher> {
    if (!input.purchaseOrderId && !input.supplierId) {
      throw new DomainError('INVALID_STATE', '预付必须挂供应商：无采购单时 supplierId 必填', 400);
    }
    let supplierId = input.supplierId ?? undefined;
    if (input.purchaseOrderId) {
      const order = await this.db.findPurchaseOrder(input.purchaseOrderId);
      if (!order) throw new DomainError('NOT_FOUND', `采购订单 ${input.purchaseOrderId} 不存在`, 404);
      if (order.total.currency !== input.amount.currency) {
        throw new DomainError(
          'INVALID_STATE',
          `付款币种 ${input.amount.currency} 与采购单币种 ${order.total.currency} 不一致`,
          400,
        );
      }
      if (!supplierId) supplierId = order.supplierId;
    }
    if (supplierId) {
      const supplier = await this.db.findSupplier(supplierId);
      if (!supplier) throw new DomainError('NOT_FOUND', `供应商 ${supplierId} 不存在`, 404);
    }
    const voucher: PaymentVoucher = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      paymentNo: await nextDocNo('PY', (p) => this.db.listPaymentVouchers(p), (v) => v.paymentNo),
      ...(supplierId ? { supplierId } : {}),
      ...(input.purchaseOrderId ? { purchaseOrderId: input.purchaseOrderId } : {}),
      amount: input.amount,
      method: input.method,
      status: 'draft',
      ...(input.remark ? { remark: input.remark } : {}),
      createdAt: new Date().toISOString(),
      confirmedAt: null,
    };
    await this.db.savePaymentVoucher(voucher);
    return voucher;
  }

  /**
   * PATCH 唯一入口（RESTful，与收款单同款）：确认 / 作废 / 核销 / 草稿改金额共用一个 PATCH。
   * 处理顺序（同传时）：先改金额（仅草稿）、后状态流转，同一事务——改完再确认时
   * 审批门槛与自动核销都按新金额；status confirmed + allocation 同带先确认再核销；
   * status voided + allocation / amount 拒绝，amount + allocation 拒绝
   * （改金额须草稿、核销须已确认，两者不可同单完成，请分两次 PATCH）。
   * 审批驳回后付款单保持 draft（见 ApprovalService.applyRejected），
   * 驳回后可在此改金额再重新确认发起审批。
   */
  async updatePaymentVoucher(
    id: string,
    input: UpdatePaymentVoucherRequest,
    actor?: ApprovalActor,
  ): Promise<PaymentVoucher> {
    void actor;
    if (input.status === 'voided' && input.allocation) {
      throw new DomainError('INVALID_STATE', '作废不能同时核销', 409);
    }
    if (input.status === 'voided' && input.amount) {
      throw new DomainError('INVALID_STATE', '作废不能同时改金额', 409);
    }
    if (input.amount && input.allocation) {
      throw new DomainError(
        'INVALID_STATE',
        '改金额不能同时核销：改金额仅草稿可改、核销须已确认，请先改金额并确认后再核销',
        409,
      );
    }
    // 确认 + 核销同带且命中审批规则：先把审批实例发起并落库，再 409 引导先完成审批再核销
    // （若在主事务内抛错，实例会随回滚消失，审批人无单可审）。
    if (input.status === 'confirmed' && input.allocation) {
      const voucher = await this.requirePaymentVoucher(id);
      if (voucher.status === 'draft') {
        const instance = await this.db.runInTransaction((tx) =>
          this.approvals.ensureInstance(tx, 'payment_voucher', voucher.id, voucher.paymentNo, voucher.amount),
        );
        if (instance) {
          throw new DomainError(
            'INVALID_STATE',
            `付款单 ${voucher.paymentNo} 金额命中审批规则，已发起审批，请先完成审批再核销`,
            409,
          );
        }
      }
    }
    return this.db.runInTransaction(async (tx) => {
      let voucher = await this.requirePaymentVoucherTx(tx, id);
      if (input.amount) voucher = await this.editAmountInTransaction(tx, voucher, input.amount);
      if (input.status === 'confirmed') {
        // 命中审批规则：只生成实例、返回仍 draft（审批中）；全部通过后由引擎确认 + 自动核销。
        // 未命中走原确认（confirmInTransaction）。
        assertPaymentVoucherTransition(voucher.status, 'confirmed');
        const instance = await this.approvals.ensureInstance(
          tx,
          'payment_voucher',
          voucher.id,
          voucher.paymentNo,
          voucher.amount,
        );
        if (!instance) voucher = await this.confirmInTransaction(tx, voucher);
      } else if (input.status === 'voided') {
        voucher = await this.voidInTransaction(tx, voucher);
        await this.approvals.cancelPending(tx, 'payment_voucher', voucher.id);
      }
      if (input.allocation) voucher = await this.allocateInTransaction(tx, voucher, input.allocation);
      return this.withAllocated(tx, voucher);
    });
  }

  /**
   * 草稿改金额：仅 draft 可改，非草稿抛引导错误；金额须 > 0（schema 已保证，service 再验）、
   * 币种须与原单一致（挂采购单时原币种已与采购单对齐，不许改币种绕开）。
   * 草稿无核销，未核销额口径照现有 withAllocated（未核销不填派生字段）。
   * 改金额会终止在途审批（金额已变，须重新确认发起），避免按旧快照审新金额。
   */
  private async editAmountInTransaction(
    tx: DatabasePort,
    voucher: PaymentVoucher,
    amount: { amount: number; currency: string },
  ): Promise<PaymentVoucher> {
    if (voucher.status !== 'draft') {
      throw new DomainError(
        'INVALID_STATE',
        `付款单 ${voucher.paymentNo} 当前状态 ${voucher.status} 不可改金额，仅草稿可改；` +
          '已确认付款单请作废后按正确金额重新建单',
        409,
      );
    }
    if (amount.amount <= 0) {
      throw new DomainError('INVALID_STATE', '付款金额必须大于 0', 400);
    }
    if (amount.currency !== voucher.amount.currency) {
      throw new DomainError(
        'INVALID_STATE',
        `付款币种不可改：原单币种 ${voucher.amount.currency}，如需换币种请作废后重新建单`,
        400,
      );
    }
    voucher.amount = amount;
    await tx.savePaymentVoucher(voucher);
    await this.approvals.cancelPending(tx, 'payment_voucher', voucher.id);
    return voucher;
  }

  /**
   * 核销供应商校验（手动 / 自动同口径）：付款单供应商与采购单供应商不一致抛
   * ALLOCATION_PARTY_MISMATCH，引导核对供应商；付款单未挂供应商的存量旧单
   * 无从校验、行为不变（建单口径下挂单必有供应商，此分支只兜存量）。
   */
  private assertAllocationSupplier(voucher: PaymentVoucher, order: PurchaseOrder): void {
    if (!voucher.supplierId || voucher.supplierId === order.supplierId) return;
    throw new DomainError(
      'ALLOCATION_PARTY_MISMATCH',
      `付款单 ${voucher.paymentNo} 的供应商与采购单 ${order.orderNo} 的供应商不一致，不可核销；` +
        '请核对供应商：选对该供应商的采购单，或作废付款单后按正确供应商重新建单',
      409,
    );
  }

  /** 确认：draft -> confirmed；随后若挂单且采购单可核销，自动核销 min(单据金额, 剩余应付） */
  private async confirmInTransaction(tx: DatabasePort, voucher: PaymentVoucher): Promise<PaymentVoucher> {
    assertPaymentVoucherTransition(voucher.status, 'confirmed');
    voucher.status = 'confirmed';
    voucher.confirmedAt = new Date().toISOString();
    await tx.savePaymentVoucher(voucher);
    const allocated = voucher.purchaseOrderId ? await this.autoAllocate(tx, voucher) : 0;
    // 总账：借应付（已核销）/ 预付（未核销），贷银行 / 现金，同事务生成
    await this.ledger.postPaymentConfirmed(tx, voucher, allocated);
    return voucher;
  }

  /** 确认时自动核销：只针对已提交及之后的采购单；草稿采购单不自动核销，待提交后再 PATCH 核销 */
  /** 返回本次自动核销额（分），供总账凭证借应付 / 借预付拆分；未核销返回 0 */
  private async autoAllocate(tx: DatabasePort, voucher: PaymentVoucher): Promise<number> {
    const order = await tx.findPurchaseOrder(voucher.purchaseOrderId as string);
    if (!order) return 0;
    if (!ALLOCATABLE_PURCHASE_STATUSES.includes(order.status)) return 0;
    // 自动核销同口径校验供应商：不一致抛错拦截确认，引导作废重建，不静默错核
    this.assertAllocationSupplier(voucher, order);
    const allocated = allocatedSum(await this.allocationsForOrder(tx, order.id));
    const remaining = remainingDue(order.total.amount, allocated);
    if (remaining <= 0) return 0;
    const amount = Math.min(voucher.amount.amount, remaining);
    await tx.saveAllocation({
      id: randomUUID(),
      tenantId: TENANT_ID,
      docType: 'payment',
      docId: voucher.id,
      orderId: order.id,
      amount: { amount, currency: voucher.amount.currency },
      createdAt: new Date().toISOString(),
    });
    return amount;
  }

  /**
   * 手动核销：付款单须 confirmed；核销金额 > 0（Zod 已保证）、≤ 单据未核销余额、
   * ≤ 采购单剩余应付；采购单须已提交 / 已审核 / 部分入库 / 已入库。
   * 采购订单没有已付款状态，核销只记金额，不推订单状态。
   */
  private async allocateInTransaction(
    tx: DatabasePort,
    voucher: PaymentVoucher,
    allocation: { purchaseOrderId: string; amount: { amount: number; currency: string } },
  ): Promise<PaymentVoucher> {
    if (voucher.status !== 'confirmed') {
      throw new DomainError('INVALID_STATE', `付款单 ${voucher.status} 不可核销，仅已确认可核销`, 409);
    }
    const order = await tx.findPurchaseOrder(allocation.purchaseOrderId);
    if (!order) throw new DomainError('NOT_FOUND', `采购订单 ${allocation.purchaseOrderId} 不存在`, 404);
    if (!ALLOCATABLE_PURCHASE_STATUSES.includes(order.status)) {
      throw new DomainError(
        'INVALID_STATE',
        `采购订单 ${order.orderNo} 状态 ${order.status} 不可核销，仅已提交 / 已审核 / 部分入库 / 已入库可核销`,
        409,
      );
    }
    this.assertAllocationSupplier(voucher, order);
    if (order.total.currency !== allocation.amount.currency) {
      throw new DomainError(
        'INVALID_STATE',
        `核销币种 ${allocation.amount.currency} 与采购单币种 ${order.total.currency} 不一致`,
        400,
      );
    }
    const voucherAllocated = allocatedSum(await this.allocationsForVoucher(tx, voucher.id));
    const voucherRemaining = voucher.amount.amount - voucherAllocated;
    if (allocation.amount.amount > voucherRemaining) {
      throw new DomainError(
        'INVALID_STATE',
        `核销金额超过付款单未核销余额（未核销 ¥${(voucherRemaining / 100).toFixed(2)}）`,
        409,
      );
    }
    const orderAllocated = allocatedSum(await this.allocationsForOrder(tx, order.id));
    const orderRemaining = remainingDue(order.total.amount, orderAllocated);
    if (allocation.amount.amount > orderRemaining) {
      throw new DomainError(
        'INVALID_STATE',
        `核销金额超过采购单剩余应付（剩余 ¥${(orderRemaining / 100).toFixed(2)}）`,
        409,
      );
    }
    const allocationId = randomUUID();
    await tx.saveAllocation({
      id: allocationId,
      tenantId: TENANT_ID,
      docType: 'payment',
      docId: voucher.id,
      orderId: order.id,
      amount: allocation.amount,
      createdAt: new Date().toISOString(),
    });
    // 总账：借应付 / 贷预付，幂等键带核销记录 id
    await this.ledger.postPaymentAllocation(tx, voucher, allocationId, allocation.amount);
    return voucher;
  }

  /**
   * 作废：draft 直接作废；confirmed 作废时同一事务内删掉该单的全部核销。
   * 无余额回退（付款单没有余额方式）、无订单回推（采购订单没有已付款状态）。
   */
  private async voidInTransaction(tx: DatabasePort, voucher: PaymentVoucher): Promise<PaymentVoucher> {
    assertPaymentVoucherTransition(voucher.status, 'voided');
    if (voucher.status === 'confirmed') {
      const allocations = await this.allocationsForVoucher(tx, voucher.id);
      for (const allocation of allocations) {
        await tx.deleteAllocation(allocation.id);
      }
    }
    const wasConfirmed = voucher.status === 'confirmed';
    voucher.status = 'voided';
    await tx.savePaymentVoucher(voucher);
    // 总账：已确认单作废红冲其全部自动凭证（confirm + 手动核销 allocate:*，与收款单同口径）；
    // 存量旧单无凭证时静默跳过，不拦作废。
    if (wasConfirmed) {
      await this.ledger.reverseAllBySource(tx, 'payment_voucher', voucher.id);
    }
    return voucher;
  }

  /** 读路径派生填充已核销 / 未核销：按核销记录汇总；未核销时不填（与收款单同款） */
  private async withAllocated(db: DatabasePort, voucher: PaymentVoucher): Promise<PaymentVoucher> {
    const allocated = allocatedSum(await this.allocationsForVoucher(db, voucher.id));
    if (allocated <= 0) return voucher;
    return {
      ...voucher,
      allocatedAmount: { amount: allocated, currency: voucher.amount.currency },
      unallocatedAmount: { amount: voucher.amount.amount - allocated, currency: voucher.amount.currency },
    };
  }

  /** 分页循环拉全量核销记录（与 DashboardService.collectAll 同口径） */
  private async collectAllocations(
    db: DatabasePort,
    query: { docId?: string; orderId?: string; docType?: Allocation['docType'] },
  ): Promise<Allocation[]> {
    const all: Allocation[] = [];
    let page = 1;
    for (;;) {
      const result = await db.listAllocations({ page, pageSize: 200 }, query);
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }

  private allocationsForVoucher(db: DatabasePort, docId: string): Promise<Allocation[]> {
    return this.collectAllocations(db, { docId, docType: 'payment' });
  }

  private allocationsForOrder(db: DatabasePort, orderId: string): Promise<Allocation[]> {
    return this.collectAllocations(db, { orderId, docType: 'payment' });
  }

  private async requirePaymentVoucher(id: string): Promise<PaymentVoucher> {
    const voucher = await this.db.findPaymentVoucher(id);
    if (!voucher) throw new DomainError('NOT_FOUND', `付款单 ${id} 不存在`, 404);
    return voucher;
  }

  private async requirePaymentVoucherTx(tx: DatabasePort, id: string): Promise<PaymentVoucher> {
    const voucher = await tx.findPaymentVoucher(id);
    if (!voucher) throw new DomainError('NOT_FOUND', `付款单 ${id} 不存在`, 404);
    return voucher;
  }
}
