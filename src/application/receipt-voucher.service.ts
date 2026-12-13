import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  Allocation,
  CreateReceiptVoucherRequest,
  PageQueryParams,
  ReceiptVoucher,
  Rma,
  SalesOrder,
  UpdateReceiptVoucherRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { allocatedSum, netDue, remainingDue } from '../domain/finance';
import { assertTransition } from '../domain/order-state';
import { assertReceiptVoucherTransition } from '../domain/receipt-voucher-state';
import { AccountingService } from './accounting.service';
import { TENANT_ID } from '../domain/tenant';

/** 销售订单可核销的状态：已确认或已付款；草稿 / 已取消 / 已履约不可核销 */
const ALLOCATABLE_ORDER_STATUSES: readonly SalesOrder['status'][] = ['confirmed', 'paid'];

@Injectable()
export class ReceiptVoucherService {
  private readonly ledger: AccountingService;

  constructor(private readonly db: DatabasePort) {
    this.ledger = new AccountingService(db);
  }

  async listReceiptVouchers(params: PageQueryParams): Promise<Page<ReceiptVoucher>> {
    const page = await this.db.listReceiptVouchers(params);
    return {
      ...page,
      items: await Promise.all(page.items.map((v) => this.withAllocated(this.db, v))),
    };
  }

  async findReceiptVoucher(id: string): Promise<ReceiptVoucher> {
    return this.withAllocated(this.db, await this.requireReceiptVoucher(id));
  }

  /**
   * 嵌套读端点 GET /finance/receipts/:id/allocations：先验单据存在（404），
   * 再按 docId + docType 过滤核销记录；createdAt 升序（先核销的在前），
   * 与既有列表的倒序习惯不同——抽屉里按时间线看钱核销到哪张单，升序才顺。
   */
  async listAllocations(id: string, params: PageQueryParams): Promise<Page<Allocation>> {
    await this.requireReceiptVoucher(id);
    return this.db.listAllocations(params, { docId: id, docType: 'receipt', order: 'asc' });
  }

  /**
   * 建收款单：预收（无 orderId）时 customerId 必填（schema superRefine 已挡，service 再验一次）；
   * 有 orderId 时订单须存在、金额 > 0（Zod 已保证）、币种与订单一致；
   * customerId 为空时取订单的客户；单号 RC-。
   */
  async createReceiptVoucher(input: CreateReceiptVoucherRequest): Promise<ReceiptVoucher> {
    if (!input.orderId && !input.customerId) {
      throw new DomainError('INVALID_STATE', '预收必须挂客户：无订单时 customerId 必填', 400);
    }
    let customerId = input.customerId ?? undefined;
    if (input.orderId) {
      const order = await this.db.findOrder(input.orderId);
      if (!order) throw new DomainError('NOT_FOUND', `订单 ${input.orderId} 不存在`, 404);
      if (order.total.currency !== input.amount.currency) {
        throw new DomainError(
          'INVALID_STATE',
          `收款币种 ${input.amount.currency} 与订单币种 ${order.total.currency} 不一致`,
          400,
        );
      }
      if (!customerId) customerId = order.customerId ?? undefined;
    }
    if (customerId) {
      const customer = await this.db.findCustomer(customerId);
      if (!customer) throw new DomainError('NOT_FOUND', `客户 ${customerId} 不存在`, 404);
    }
    const voucher: ReceiptVoucher = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      receiptNo: await nextDocNo('RC', (p) => this.db.listReceiptVouchers(p), (v) => v.receiptNo),
      ...(customerId ? { customerId } : {}),
      ...(input.orderId ? { orderId: input.orderId } : {}),
      amount: input.amount,
      method: input.method,
      status: 'draft',
      ...(input.remark ? { remark: input.remark } : {}),
      createdAt: new Date().toISOString(),
      confirmedAt: null,
    };
    await this.db.saveReceiptVoucher(voucher);
    return voucher;
  }

  /**
   * PATCH 唯一入口（RESTful，不再为 confirm / void / allocate 各建动作端点）：
   * - 只带 status：确认（draft -> confirmed）或作废（draft / confirmed -> voided）；
   * - 只带 allocation：对已确认单据做一次核销；
   * - status confirmed + allocation：同一事务内先确认再核销；
   * - status voided + allocation：拒绝（作废不能同时核销）。
   * 空 body 由 Zod 拒绝，status 不接受 draft（schema 已保证）。
   */
  async updateReceiptVoucher(
    id: string,
    input: UpdateReceiptVoucherRequest,
  ): Promise<ReceiptVoucher> {
    if (input.status === 'voided' && input.allocation) {
      throw new DomainError('INVALID_STATE', '作废不能同时核销', 409);
    }
    return this.db.runInTransaction(async (tx) => {
      let voucher = await this.requireReceiptVoucherTx(tx, id);
      if (input.status === 'confirmed') voucher = await this.confirmInTransaction(tx, voucher);
      else if (input.status === 'voided') voucher = await this.voidInTransaction(tx, voucher);
      // generatedVoucherNo 只挂本次确认的响应、不落库：核销再保存前先摘下，返回时挂回
      const generatedVoucherNo = voucher.generatedVoucherNo;
      delete voucher.generatedVoucherNo;
      if (input.allocation) voucher = await this.allocateInTransaction(tx, voucher, input.allocation);
      const result = await this.withAllocated(tx, voucher);
      return generatedVoucherNo ? { ...result, generatedVoucherNo } : result;
    });
  }

  /**
   * 确认：draft -> confirmed。method 为 balance 时同一事务内复用旧 payOrder 的余额逻辑——
   * 验客户、验余额、扣款、记 consume 流水（remark 写收款单号）；
   * 余额不足 409、无客户 400。随后若挂单且订单可核销，自动核销
   * min(单据金额, 剩余应收)，满额时把订单推到 paid（复用 assertTransition）。
   */
  private async confirmInTransaction(tx: DatabasePort, voucher: ReceiptVoucher): Promise<ReceiptVoucher> {
    assertReceiptVoucherTransition(voucher.status, 'confirmed');
    const now = new Date().toISOString();
    if (voucher.method === 'balance') {
      if (!voucher.customerId) {
        throw new DomainError('INVALID_STATE', '该收款单未关联客户，不能用余额收款', 400);
      }
      const customer = await tx.findCustomer(voucher.customerId);
      if (!customer) throw new DomainError('NOT_FOUND', `客户 ${voucher.customerId} 不存在`, 404);
      if (voucher.amount.currency !== customer.balance.currency) {
        throw new DomainError(
          'INVALID_STATE',
          `收款币种 ${voucher.amount.currency} 与客户余额币种 ${customer.balance.currency} 不一致`,
          400,
        );
      }
      if (customer.balance.amount < voucher.amount.amount) {
        throw new DomainError(
          'INSUFFICIENT_BALANCE',
          `客户余额不足（余额 ¥${(customer.balance.amount / 100).toFixed(2)}，收款单 ¥${(voucher.amount.amount / 100).toFixed(2)}）`,
          409,
        );
      }
      const balanceAfter = {
        amount: customer.balance.amount - voucher.amount.amount,
        currency: customer.balance.currency,
      };
      await tx.saveCustomer({ ...customer, balance: balanceAfter });
      await tx.saveBalanceTransaction({
        id: randomUUID(),
        tenantId: TENANT_ID,
        customerId: customer.id,
        kind: 'consume',
        amount: voucher.amount,
        balanceAfter,
        remark: `收款单 ${voucher.receiptNo} 余额扣款`,
        createdAt: now,
      });
    }
    voucher.status = 'confirmed';
    voucher.confirmedAt = now;
    await tx.saveReceiptVoucher(voucher);
    const allocated = voucher.orderId ? await this.autoAllocate(tx, voucher) : 0;
    // 总账：借银行 / 现金 / 预收（余额），贷应收（已核销）/ 预收（未核销），同事务生成；
    // 凭证号挂回响应供前端提示跳转（保存已在前面完成，此字段不落库）
    const generated = await this.ledger.postReceiptConfirmed(tx, voucher, allocated);
    if (generated) voucher.generatedVoucherNo = generated.voucherNo;
    return voucher;
  }

  /**
   * 确认时自动核销：只针对已确认 / 已付款的订单——草稿单收款只记钱不核销
   * （订单未确认时无“应收”可言），待订单确认后再由 PATCH 核销；
   * 已履约 / 已取消的订单同样不自动核销，钱留在单据未核销余额里。
   */
  /** 返回本次自动核销额（分），供总账凭证贷应收 / 贷预收拆分；未核销返回 0 */
  private async autoAllocate(tx: DatabasePort, voucher: ReceiptVoucher): Promise<number> {
    const order = await tx.findOrder(voucher.orderId as string);
    if (!order) return 0;
    if (!ALLOCATABLE_ORDER_STATUSES.includes(order.status)) return 0;
    // 自动核销与手动核销同口径：收款单客户与订单客户不一致时整单确认回滚，
    // 引导核对客户（草稿单可作废后按正确客户重建），不把钱核销到别家订单上。
    await this.assertAllocationPartyMatches(tx, voucher, order);
    const net = netDue(order.total.amount, await this.refundedForOrder(tx, order.id));
    const allocated = allocatedSum(await this.allocationsForOrder(tx, order.id));
    const remaining = remainingDue(net, allocated);
    if (remaining <= 0) return 0;
    const amount = Math.min(voucher.amount.amount, remaining);
    await tx.saveAllocation({
      id: randomUUID(),
      tenantId: TENANT_ID,
      docType: 'receipt',
      docId: voucher.id,
      orderId: order.id,
      amount: { amount, currency: voucher.amount.currency },
      createdAt: new Date().toISOString(),
    });
    if (allocated + amount >= net) {
      assertTransition(order.status, 'paid');
      order.status = 'paid';
      await tx.saveOrder(order);
    }
    return amount;
  }

  /**
   * 手动核销：收款单须 confirmed；核销金额 > 0（Zod 已保证）、≤ 单据未核销余额、
   * ≤ 订单剩余应收；订单须 confirmed 或 paid；满额同样把订单推到 paid。
   * 收款单客户须与订单客户一致（散客口径：两边都无客户放行，一边有一边无
   * 视为不一致），不一致抛 ALLOCATION_PARTY_MISMATCH 引导核对客户——
   * 预收单核销时才指定订单，但只能核销到同一客户的订单。
   */
  private async allocateInTransaction(
    tx: DatabasePort,
    voucher: ReceiptVoucher,
    allocation: { orderId: string; amount: { amount: number; currency: string } },
  ): Promise<ReceiptVoucher> {
    if (voucher.status !== 'confirmed') {
      throw new DomainError('INVALID_STATE', `收款单 ${voucher.status} 不可核销，仅已确认可核销`, 409);
    }
    const order = await tx.findOrder(allocation.orderId);
    if (!order) throw new DomainError('NOT_FOUND', `订单 ${allocation.orderId} 不存在`, 404);
    await this.assertAllocationPartyMatches(tx, voucher, order);
    if (!ALLOCATABLE_ORDER_STATUSES.includes(order.status)) {
      throw new DomainError(
        'INVALID_STATE',
        `订单 ${order.orderNo} 状态 ${order.status} 不可核销，仅已确认或已付款可核销`,
        409,
      );
    }
    if (order.total.currency !== allocation.amount.currency) {
      throw new DomainError(
        'INVALID_STATE',
        `核销币种 ${allocation.amount.currency} 与订单币种 ${order.total.currency} 不一致`,
        400,
      );
    }
    const voucherAllocated = allocatedSum(await this.allocationsForVoucher(tx, voucher.id));
    const voucherRemaining = voucher.amount.amount - voucherAllocated;
    if (allocation.amount.amount > voucherRemaining) {
      throw new DomainError(
        'INVALID_STATE',
        `核销金额超过收款单未核销余额（未核销 ¥${(voucherRemaining / 100).toFixed(2)}）`,
        409,
      );
    }
    const net = netDue(order.total.amount, await this.refundedForOrder(tx, order.id));
    const orderAllocated = allocatedSum(await this.allocationsForOrder(tx, order.id));
    const orderRemaining = remainingDue(net, orderAllocated);
    if (allocation.amount.amount > orderRemaining) {
      throw new DomainError(
        'INVALID_STATE',
        `核销金额超过订单剩余应收（剩余 ¥${(orderRemaining / 100).toFixed(2)}）`,
        409,
      );
    }
    const allocationId = randomUUID();
    await tx.saveAllocation({
      id: allocationId,
      tenantId: TENANT_ID,
      docType: 'receipt',
      docId: voucher.id,
      orderId: order.id,
      amount: allocation.amount,
      createdAt: new Date().toISOString(),
    });
    // 总账：借预收 / 贷应收，幂等键带核销记录 id
    await this.ledger.postReceiptAllocation(tx, voucher, allocationId, allocation.amount);
    if (orderAllocated + allocation.amount.amount >= net) {
      assertTransition(order.status, 'paid');
      order.status = 'paid';
      await tx.saveOrder(order);
    }
    return voucher;
  }

  /**
   * 作废：draft 直接作废；confirmed 作废时同一事务内删掉该单的全部核销，
   * 余额方式的把扣掉的余额还回客户（kind 用 'topup'——余额流水只有
   * topup / consume 两档，没有 'refund'，remark 写明是作废回退）。
   * 订单曾因此单推到 paid、且仍是 paid、且没有任何发货单、且删掉本单核销后
   * 累计 < 净应收时，把订单推回 confirmed（paid -> confirmed 回退边）。
   * 订单已 fulfilled 或已有发货单时拒绝作废 409。
   */
  private async voidInTransaction(tx: DatabasePort, voucher: ReceiptVoucher): Promise<ReceiptVoucher> {
    assertReceiptVoucherTransition(voucher.status, 'voided');
    if (voucher.status === 'confirmed') {
      const allocations = await this.allocationsForVoucher(tx, voucher.id);
      const orderIds = [...new Set(allocations.map((a) => a.orderId))];
      for (const orderId of orderIds) {
        const order = await tx.findOrder(orderId);
        if (!order) continue;
        if (order.status === 'fulfilled') {
          throw new DomainError('INVALID_STATE', `订单 ${order.orderNo} 已完成，不能作废收款单`, 409);
        }
        if (await this.hasShipment(tx, orderId)) {
          throw new DomainError('INVALID_STATE', `订单 ${order.orderNo} 已有发货单，不能作废收款单`, 409);
        }
      }
      for (const orderId of orderIds) {
        const order = await tx.findOrder(orderId);
        if (!order || order.status !== 'paid') continue;
        const net = netDue(order.total.amount, await this.refundedForOrder(tx, orderId));
        const kept = allocatedSum(await this.allocationsForOrder(tx, orderId))
          - allocatedSum(allocations.filter((a) => a.orderId === orderId));
        if (kept < net) {
          assertTransition(order.status, 'confirmed');
          order.status = 'confirmed';
          await tx.saveOrder(order);
        }
      }
      if (voucher.method === 'balance' && voucher.customerId) {
        const customer = await tx.findCustomer(voucher.customerId);
        if (!customer) throw new DomainError('NOT_FOUND', `客户 ${voucher.customerId} 不存在`, 404);
        const balanceAfter = {
          amount: customer.balance.amount + voucher.amount.amount,
          currency: customer.balance.currency,
        };
        await tx.saveCustomer({ ...customer, balance: balanceAfter });
        await tx.saveBalanceTransaction({
          id: randomUUID(),
          tenantId: TENANT_ID,
          customerId: customer.id,
          kind: 'topup',
          amount: voucher.amount,
          balanceAfter,
          remark: `收款单 ${voucher.receiptNo} 作废回退`,
          createdAt: new Date().toISOString(),
        });
      }
      for (const allocation of allocations) {
        await tx.deleteAllocation(allocation.id);
      }
    }
    const wasConfirmed = voucher.status === 'confirmed';
    voucher.status = 'voided';
    await tx.saveReceiptVoucher(voucher);
    // 总账：已确认单作废红冲其全部自动凭证（confirm + 手动核销 allocate:*，作废已删全部核销，
    // 只冲 confirm 会留核销凭证残额）；存量旧单无凭证时静默跳过，不拦作废。
    if (wasConfirmed) {
      await this.ledger.reverseAllBySource(tx, 'receipt_voucher', voucher.id);
    }
    return voucher;
  }

  /**
   * 核销客户校验（手动 / 自动同口径）：收款单客户与订单客户须一致；
   * 两边都无客户（散客）放行，一边有一边无视为不一致。
   */
  private async assertAllocationPartyMatches(
    tx: DatabasePort,
    voucher: ReceiptVoucher,
    order: SalesOrder,
  ): Promise<void> {
    const voucherCustomerId = voucher.customerId ?? null;
    const orderCustomerId = order.customerId ?? null;
    if (voucherCustomerId === orderCustomerId) return;
    const label = async (customerId: string | null): Promise<string> => {
      if (!customerId) return '散客（无客户）';
      const customer = await tx.findCustomer(customerId);
      return customer ? customer.name : '未知客户';
    };
    throw new DomainError(
      'ALLOCATION_PARTY_MISMATCH',
      `收款单 ${voucher.receiptNo} 的客户（${await label(voucherCustomerId)}）与订单 ${order.orderNo} 的客户（${await label(orderCustomerId)}）不一致，请核对客户后再核销`,
      409,
    );
  }

  /**
   * 读路径派生填充已核销 / 未核销：按核销记录汇总；未核销时不填
   * （写法照抄 QuotationService.withConvertedOrderNo）。
   */
  private async withAllocated(db: DatabasePort, voucher: ReceiptVoucher): Promise<ReceiptVoucher> {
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
    return this.collectAllocations(db, { docId, docType: 'receipt' });
  }

  private allocationsForOrder(db: DatabasePort, orderId: string): Promise<Allocation[]> {
    return this.collectAllocations(db, { orderId, docType: 'receipt' });
  }

  /** 某订单已退款总额：status='refunded' 的退货单退款金额之和（与 DashboardService 同口径） */
  private async refundedForOrder(db: DatabasePort, orderId: string): Promise<number> {
    let refunded = 0;
    let page = 1;
    for (;;) {
      const result = await db.listRmas({ page, pageSize: 200 });
      for (const rma of result.items) {
        if (rma.orderId === orderId && rma.status === 'refunded') refunded += rma.refundAmount.amount;
      }
      if (page * 200 >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return refunded;
  }

  /** 某订单是否已有发货单（未取消的才算） */
  private async hasShipment(db: DatabasePort, orderId: string): Promise<boolean> {
    let page = 1;
    for (;;) {
      const result = await db.listShipments({ page, pageSize: 200 });
      if (result.items.some((s) => s.orderId === orderId && s.status !== 'cancelled')) return true;
      if (page * 200 >= result.total || result.items.length === 0) return false;
      page += 1;
    }
  }

  private async requireReceiptVoucher(id: string): Promise<ReceiptVoucher> {
    const voucher = await this.db.findReceiptVoucher(id);
    if (!voucher) throw new DomainError('NOT_FOUND', `收款单 ${id} 不存在`, 404);
    return voucher;
  }

  private async requireReceiptVoucherTx(tx: DatabasePort, id: string): Promise<ReceiptVoucher> {
    const voucher = await tx.findReceiptVoucher(id);
    if (!voucher) throw new DomainError('NOT_FOUND', `收款单 ${id} 不存在`, 404);
    return voucher;
  }
}
