import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  ACCOUNT_CATALOG,
  type Account,
  type AccountBalanceReport,
  type AccountLedgerRow,
  type AccountingVoucher,
  type CreateVoucherRequest,
  type CreateVoucherReversalRequest,
  type Customer,
  type GoodsReceipt,
  type Money,
  type PageQueryParams,
  type PaymentVoucher,
  type PurchaseOrder,
  type ReceiptVoucher,
  type Rma,
  type SalesOrder,
  type UpdateVoucherRequest,
  type VoucherLine,
  type VoucherSourceType,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page, type VoucherListQuery } from '../domain/ports';
import {
  assertBalanced,
  assertValidPeriod,
  buildAccountBalances,
  buildAccountLedger,
  buildVoucherLines,
  findAccount,
  voucherTotals,
  type VoucherLineInput,
} from '../domain/accounting';
import { nextDocNo } from '../domain/doc-no';
import { todayInTimezone } from '../domain/timezone';
import { assertVoucherTransition } from '../domain/voucher-state';
import { TENANT_ID } from '../domain/tenant';

/**
 * 凭证 createdAt 进程内单调递增（毫秒）：列表倒序与明细账升序都靠它定序，
 * 同一事务连生成多张凭证（确认 + 核销）也不能靠随机 UUID 次序（照抄占用明细做法）。
 */
let lastVoucherCreatedMs = 0;
function nextVoucherCreatedAt(): string {
  lastVoucherCreatedMs = Math.max(Date.now(), lastVoucherCreatedMs + 1);
  return new Date(lastVoucherCreatedMs).toISOString();
}

/** 自动凭证入参：幂等键 = (sourceType, sourceId, sourceEvent)，分录金额为分 */
export type AutoVoucherInput = {
  summary: string;
  sourceType: VoucherSourceType;
  sourceId: string;
  sourceNo: string;
  sourceEvent: string;
  lines: VoucherLineInput[];
  currency?: string;
};

/**
 * 总账服务：业务事件在同一事务内生成已记账自动凭证（失败整单回滚），
 * 手工凭证草稿 -> 审核 -> 记账，记账后只能红冲。
 * 不生成凭证的业务：发票开具 / 作废（无税额拆分、收入已在履约确认）、
 * 换货、调拨、盘点（库存内部移动 / 差异未定性，演示口径不入账）。
 * 各业务 service 按 SalesService 持有 approvals 的模式自建本类实例。
 */
@Injectable()
export class AccountingService {
  constructor(private readonly db: DatabasePort) {}

  /**
   * 生成已记账自动凭证（须在业务事务内调用）：maker / approver / poster 均为 'system'，
   * 单号「记-日期-序号」，凭证日期为上海今天。
   * 幂等：同 (sourceType, sourceId, sourceEvent) 已有非 voided 凭证则跳过返回已有
   * （履约双入口、重复确认等靠它防重）；金额为 0 的行剔除、同科目净额合并，
   * 剔除后无行或总额 0 不生成返回 null（如无成本价的退货收货）。
   */
  async postAutoVoucher(
    tx: DatabasePort,
    input: AutoVoucherInput,
  ): Promise<AccountingVoucher | null> {
    const existing = await this.findBySource(tx, input.sourceType, input.sourceId, input.sourceEvent);
    if (existing) return existing;
    const currency = input.currency ?? 'CNY';
    const lines = buildVoucherLines(input.lines, currency);
    if (lines.length === 0) return null;
    assertBalanced(lines);
    const now = nextVoucherCreatedAt();
    const { totalDebit, totalCredit } = voucherTotals(lines);
    const voucher: AccountingVoucher = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      voucherNo: await nextDocNo('记', (p) => tx.listVouchers(p), (v) => v.voucherNo),
      voucherDate: todayInTimezone(),
      summary: input.summary,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceNo: input.sourceNo,
      sourceEvent: input.sourceEvent,
      status: 'posted',
      lines,
      totalDebit: { amount: totalDebit, currency },
      totalCredit: { amount: totalCredit, currency },
      maker: 'system',
      approver: 'system',
      poster: 'system',
      reversalOfId: null,
      reversedById: null,
      createdAt: now,
      updatedAt: now,
    };
    await tx.saveVoucher(voucher);
    return voucher;
  }

  /**
   * 销售履约（订单 paid -> fulfilled 时）：借应收 / 贷收入确认订单总额；
   * 成本 = Σ行数量 × SKU 成本价（cost 为 null 的行跳过，未维护成本不估算），
   * 大于 0 时加借主营业务成本 / 贷库存商品。收入在履约确认，收款只冲应收 / 预收。
   */
  async postSalesFulfillment(
    tx: DatabasePort,
    order: SalesOrder,
  ): Promise<AccountingVoucher | null> {
    let cost = 0;
    for (const line of order.lines) {
      const sku = await tx.findSku(line.skuId);
      if (sku?.cost) cost += line.quantity * sku.cost.amount;
    }
    const total = order.total.amount;
    return this.postAutoVoucher(tx, {
      summary: `销售出库 ${order.orderNo}`,
      sourceType: 'sales_order',
      sourceId: order.id,
      sourceNo: order.orderNo,
      sourceEvent: 'fulfill',
      currency: order.total.currency,
      lines: [
        { accountCode: '1122', debit: total, credit: 0 },
        { accountCode: '5001', debit: 0, credit: total },
        ...(cost > 0
          ? [
              { accountCode: '5401', debit: cost, credit: 0 },
              { accountCode: '1405', debit: 0, credit: cost },
            ]
          : []),
      ],
    });
  }

  /**
   * 收款确认：借方按方式落银行 / 现金 / 预收（余额抵扣即冲预收），金额为单据全额；
   * 贷应收 = 本次自动核销额，贷预收 = 未核销剩余（预收 / 超收部分先挂预收，
   * 后续手动核销再借预收 / 贷应收）。余额方式同科目净额合并后只剩核销部分。
   */
  async postReceiptConfirmed(
    tx: DatabasePort,
    voucher: ReceiptVoucher,
    allocatedAmount: number,
  ): Promise<AccountingVoucher | null> {
    const total = voucher.amount.amount;
    const debitAccount = voucher.method === 'bank' ? '1002' : voucher.method === 'cash' ? '1001' : '2203';
    return this.postAutoVoucher(tx, {
      summary: `收款 ${voucher.receiptNo}`,
      sourceType: 'receipt_voucher',
      sourceId: voucher.id,
      sourceNo: voucher.receiptNo,
      sourceEvent: 'confirm',
      currency: voucher.amount.currency,
      lines: [
        { accountCode: debitAccount, debit: total, credit: 0 },
        { accountCode: '1122', debit: 0, credit: allocatedAmount },
        { accountCode: '2203', debit: 0, credit: total - allocatedAmount },
      ],
    });
  }

  /** 收款手动核销：预收转应收（借预收 / 贷应收），幂等键带核销记录 id，一次核销一张 */
  async postReceiptAllocation(
    tx: DatabasePort,
    voucher: ReceiptVoucher,
    allocationId: string,
    amount: Money,
  ): Promise<AccountingVoucher | null> {
    return this.postAutoVoucher(tx, {
      summary: `收款核销 ${voucher.receiptNo}`,
      sourceType: 'receipt_voucher',
      sourceId: voucher.id,
      sourceNo: voucher.receiptNo,
      sourceEvent: `allocate:${allocationId}`,
      currency: amount.currency,
      lines: [
        { accountCode: '2203', debit: amount.amount, credit: 0 },
        { accountCode: '1122', debit: 0, credit: amount.amount },
      ],
    });
  }

  /** 客户充值：借银行 / 贷预收（余额即预收账款，余额收款确认时再冲预收） */
  async postCustomerTopup(
    tx: DatabasePort,
    customer: Customer,
    balanceTxId: string,
    amount: Money,
  ): Promise<AccountingVoucher | null> {
    return this.postAutoVoucher(tx, {
      summary: `客户充值 ${customer.name}`,
      sourceType: 'customer_topup',
      sourceId: customer.id,
      sourceNo: customer.code,
      sourceEvent: `topup:${balanceTxId}`,
      currency: amount.currency,
      lines: [
        { accountCode: '1002', debit: amount.amount, credit: 0 },
        { accountCode: '2203', debit: 0, credit: amount.amount },
      ],
    });
  }

  /**
   * 采购入库：借库存商品 / 贷应付，金额 = Σ本次入库数量 × 采购行单价
   * （按入库单行逐行取采购单同 SKU 行单价；分批入库每次一张凭证）。
   */
  async postPurchaseReceipt(
    tx: DatabasePort,
    receipt: GoodsReceipt,
    order: PurchaseOrder,
  ): Promise<AccountingVoucher | null> {
    let amount = 0;
    for (const line of receipt.lines) {
      const orderLine = order.lines.find((l) => l.skuId === line.skuId);
      if (orderLine) amount += line.quantity * orderLine.unitPrice.amount;
    }
    return this.postAutoVoucher(tx, {
      summary: `采购入库 ${order.orderNo}`,
      sourceType: 'purchase_receipt',
      sourceId: receipt.id,
      sourceNo: receipt.receiptNo,
      sourceEvent: 'receive',
      currency: order.total.currency,
      lines: [
        { accountCode: '1405', debit: amount, credit: 0 },
        { accountCode: '2202', debit: 0, credit: amount },
      ],
    });
  }

  /**
   * 付款确认：借应付 = 本次自动核销额，借预付 = 未核销剩余（预付 / 超付先挂预付，
   * 后续手动核销再借应付 / 贷预付）；贷银行 / 现金为单据全额。
   */
  async postPaymentConfirmed(
    tx: DatabasePort,
    voucher: PaymentVoucher,
    allocatedAmount: number,
  ): Promise<AccountingVoucher | null> {
    const total = voucher.amount.amount;
    const creditAccount = voucher.method === 'bank' ? '1002' : '1001';
    return this.postAutoVoucher(tx, {
      summary: `付款 ${voucher.paymentNo}`,
      sourceType: 'payment_voucher',
      sourceId: voucher.id,
      sourceNo: voucher.paymentNo,
      sourceEvent: 'confirm',
      currency: voucher.amount.currency,
      lines: [
        { accountCode: '2202', debit: allocatedAmount, credit: 0 },
        { accountCode: '1123', debit: total - allocatedAmount, credit: 0 },
        { accountCode: creditAccount, debit: 0, credit: total },
      ],
    });
  }

  /** 付款手动核销：预付转应付（借应付 / 贷预付），幂等键带核销记录 id */
  async postPaymentAllocation(
    tx: DatabasePort,
    voucher: PaymentVoucher,
    allocationId: string,
    amount: Money,
  ): Promise<AccountingVoucher | null> {
    return this.postAutoVoucher(tx, {
      summary: `付款核销 ${voucher.paymentNo}`,
      sourceType: 'payment_voucher',
      sourceId: voucher.id,
      sourceNo: voucher.paymentNo,
      sourceEvent: `allocate:${allocationId}`,
      currency: amount.currency,
      lines: [
        { accountCode: '2202', debit: amount.amount, credit: 0 },
        { accountCode: '1123', debit: 0, credit: amount.amount },
      ],
    });
  }

  /**
   * 退货收货：成本冲回（借库存商品 / 贷主营业务成本，数量 × SKU 成本价）；
   * SKU 未维护成本价时不生成凭证（与销售履约跳过无成本行同口径）。
   */
  async postRmaReceived(tx: DatabasePort, rma: Rma): Promise<AccountingVoucher | null> {
    const sku = await tx.findSku(rma.skuId);
    const cost = sku?.cost ? rma.quantity * sku.cost.amount : 0;
    if (cost <= 0) return null;
    return this.postAutoVoucher(tx, {
      summary: `退货入库 ${rma.rmaNo}`,
      sourceType: 'rma_refund',
      sourceId: rma.id,
      sourceNo: rma.rmaNo,
      sourceEvent: 'receive',
      currency: rma.refundAmount.currency,
      lines: [
        { accountCode: '1405', debit: cost, credit: 0 },
        { accountCode: '5401', debit: 0, credit: cost },
      ],
    });
  }

  /** 退货退款：收入冲回（借主营业务收入 / 贷银行存款，退款金额；不接真实支付，口径同退货单） */
  async postRmaRefund(tx: DatabasePort, rma: Rma): Promise<AccountingVoucher | null> {
    const amount = rma.refundAmount.amount;
    return this.postAutoVoucher(tx, {
      summary: `退货退款 ${rma.rmaNo}`,
      sourceType: 'rma_refund',
      sourceId: rma.id,
      sourceNo: rma.rmaNo,
      sourceEvent: 'refund',
      currency: rma.refundAmount.currency,
      lines: [
        { accountCode: '5001', debit: amount, credit: 0 },
        { accountCode: '1002', debit: 0, credit: amount },
      ],
    });
  }

  /**
   * 红冲一张已记账凭证（须在事务内调用）：另建借贷互换的反向凭证（posted），
   * 原凭证状态不动、只回填 reversedById。已红冲 / 非 posted / 红冲凭证本身再红冲均 409。
   * summary 缺省「红冲 {原凭证号} {原摘要}」，手工红冲可传自定义摘要。
   * options.manualOnly 为手工红冲入口的内部标记：只允许 manual 来源凭证，
   * 系统自动凭证（sourceType 非 manual）抛 VOUCHER_NOT_REVERSIBLE，引导作废
   * 来源单据自动红冲；业务作废走 reverseBySource / reverseAllBySource 时
   * 不带此标记，自动红冲路径不受影响。
   */
  async reverseVoucherInTransaction(
    tx: DatabasePort,
    voucherId: string,
    actor: string,
    summary?: string,
    options?: { manualOnly?: boolean },
  ): Promise<AccountingVoucher> {
    const original = await tx.findVoucher(voucherId);
    if (!original) throw new DomainError('NOT_FOUND', `会计凭证 ${voucherId} 不存在`, 404);
    if (options?.manualOnly && original.sourceType !== 'manual') {
      throw new DomainError(
        'VOUCHER_NOT_REVERSIBLE',
        original.sourceType === 'reversal'
          ? `红冲凭证 ${original.voucherNo} 不可再红冲；如需更正，请作废来源单据（如收款单/付款单），凭证会自动红冲`
          : `系统凭证 ${original.voucherNo} 不能直接红冲，请作废来源单据（如收款单/付款单），凭证会自动红冲`,
        409,
      );
    }
    if (original.sourceType === 'reversal') {
      throw new DomainError('INVALID_STATE', `红冲凭证 ${original.voucherNo} 不可再红冲`, 409);
    }
    if (original.status !== 'posted') {
      throw new DomainError(
        'INVALID_STATE',
        `会计凭证 ${original.voucherNo} 状态 ${original.status} 不可红冲，仅已记账可红冲`,
        409,
      );
    }
    if (original.reversedById) {
      throw new DomainError('INVALID_STATE', `会计凭证 ${original.voucherNo} 已红冲，不可重复红冲`, 409);
    }
    const currency = original.totalDebit.currency;
    const lines: VoucherLine[] = original.lines.map((line) => ({
      id: randomUUID(),
      accountCode: line.accountCode,
      accountName: line.accountName,
      debit: { ...line.credit },
      credit: { ...line.debit },
      ...(line.summary ? { summary: line.summary } : {}),
    }));
    assertBalanced(lines);
    const now = nextVoucherCreatedAt();
    const reversal: AccountingVoucher = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      voucherNo: await nextDocNo('记', (p) => tx.listVouchers(p), (v) => v.voucherNo),
      voucherDate: todayInTimezone(),
      summary: summary?.trim() ? summary.trim() : `红冲 ${original.voucherNo} ${original.summary}`,
      sourceType: 'reversal',
      sourceId: original.id,
      sourceNo: original.voucherNo,
      sourceEvent: null,
      status: 'posted',
      lines,
      totalDebit: { amount: original.totalCredit.amount, currency },
      totalCredit: { amount: original.totalDebit.amount, currency },
      maker: actor,
      approver: actor,
      poster: actor,
      reversalOfId: original.id,
      reversedById: null,
      createdAt: now,
      updatedAt: now,
    };
    await tx.saveVoucher(reversal);
    original.reversedById = reversal.id;
    original.updatedAt = nextVoucherCreatedAt();
    await tx.saveVoucher(original);
    return reversal;
  }

  /**
   * 按来源找自动凭证并红冲（收付款作废时用）：找不到静默跳过返回 null
   * （存量旧单在总账上线前确认、无凭证，作废不报错）；已红冲的也跳过
   * （手工先红冲过，作废时不重复冲、不拦作废）。
   */
  async reverseBySource(
    tx: DatabasePort,
    sourceType: VoucherSourceType,
    sourceId: string,
    sourceEvent: string,
    actor = 'system',
  ): Promise<AccountingVoucher | null> {
    const original = await this.findBySource(tx, sourceType, sourceId, sourceEvent);
    if (!original || original.reversedById || original.status !== 'posted') return null;
    return this.reverseVoucherInTransaction(tx, original.id, actor);
  }

  /**
   * 红冲某来源单据的全部自动凭证（收付款作废时用）：confirm 一张加全部
   * allocate:* 手动核销凭证逐张红冲——作废会删掉全部核销记录，
   * 只冲 confirm 会留下核销凭证的预收 / 应收（或预付 / 应付）残额，余额表对不上。
   */
  async reverseAllBySource(
    tx: DatabasePort,
    sourceType: VoucherSourceType,
    sourceId: string,
    actor = 'system',
  ): Promise<void> {
    const all = await this.collectVouchers(tx, { sourceType, sourceId });
    // 按生成顺序红冲（createdAt 升序），与原凭证顺序镜像、明细账可读
    const targets = all
      .filter((v) => v.status === 'posted' && !v.reversedById)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const target of targets) {
      await this.reverseVoucherInTransaction(tx, target.id, actor);
    }
  }

  /** 手工凭证建单（草稿）：科目须存在、借贷平衡；同科目净额合并与自动凭证同口径 */
  async createVoucher(input: CreateVoucherRequest, actor: string): Promise<AccountingVoucher> {
    if (input.voucherDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.voucherDate)) {
      throw new DomainError('INVALID_STATE', '凭证日期须为 YYYY-MM-DD', 400);
    }
    const currency = input.lines[0]?.debit.currency ?? 'CNY';
    const lines = buildVoucherLines(
      input.lines.map((line) => ({
        accountCode: line.accountCode,
        debit: line.debit.amount,
        credit: line.credit.amount,
        ...(line.summary ? { summary: line.summary } : {}),
      })),
      currency,
    );
    assertBalanced(lines);
    const now = nextVoucherCreatedAt();
    const { totalDebit, totalCredit } = voucherTotals(lines);
    const voucher: AccountingVoucher = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      voucherNo: await nextDocNo('记', (p) => this.db.listVouchers(p), (v) => v.voucherNo),
      voucherDate: input.voucherDate ?? todayInTimezone(),
      summary: input.summary,
      sourceType: 'manual',
      sourceId: null,
      sourceNo: null,
      sourceEvent: null,
      status: 'draft',
      lines,
      totalDebit: { amount: totalDebit, currency },
      totalCredit: { amount: totalCredit, currency },
      maker: actor,
      approver: null,
      poster: null,
      reversalOfId: null,
      reversedById: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.db.saveVoucher(voucher);
    return voucher;
  }

  /**
   * 手工凭证状态流转：draft -> approved（记 approver）-> posted（记账前再验平衡、记 poster），
   * draft / approved -> voided；非法流转 409（如草稿直接记账、已记账再 PATCH）。
   */
  async updateVoucher(
    id: string,
    input: UpdateVoucherRequest,
    actor: string,
  ): Promise<AccountingVoucher> {
    return this.db.runInTransaction(async (tx) => {
      const voucher = await tx.findVoucher(id);
      if (!voucher) throw new DomainError('NOT_FOUND', `会计凭证 ${id} 不存在`, 404);
      assertVoucherTransition(voucher.status, input.status);
      if (input.status === 'approved') voucher.approver = actor;
      if (input.status === 'posted') {
        assertBalanced(voucher.lines);
        voucher.poster = actor;
      }
      voucher.status = input.status;
      voucher.updatedAt = nextVoucherCreatedAt();
      await tx.saveVoucher(voucher);
      return voucher;
    });
  }

  /**
   * 手工红冲入口（POST /finance/vouchers/:id/reversals）：整单一个事务。
   * 只允许 manual 来源凭证；系统自动凭证带 manualOnly 标记被拦，
   * 须作废来源单据触发自动红冲，避免账实脱节（凭证冲了、单据还在）。
   */
  async createVoucherReversal(
    id: string,
    input: CreateVoucherReversalRequest,
    actor: string,
  ): Promise<AccountingVoucher> {
    return this.db.runInTransaction((tx) =>
      this.reverseVoucherInTransaction(tx, id, actor, input.summary, { manualOnly: true }),
    );
  }

  listVouchers(params: PageQueryParams, query?: VoucherListQuery): Promise<Page<AccountingVoucher>> {
    return this.db.listVouchers(params, query);
  }

  async findVoucher(id: string): Promise<AccountingVoucher> {
    const voucher = await this.db.findVoucher(id);
    if (!voucher) throw new DomainError('NOT_FOUND', `会计凭证 ${id} 不存在`, 404);
    return voucher;
  }

  /** 科目目录（只读常量，返回副本防调用方改真源） */
  listAccounts(): Account[] {
    return ACCOUNT_CATALOG.map((a) => ({ ...a }));
  }

  /** 科目余额表：period 缺省 'all'；只计已记账凭证（聚合口径见 domain/accounting.ts） */
  async accountBalances(period = 'all'): Promise<AccountBalanceReport> {
    assertValidPeriod(period);
    const posted = await this.collectVouchers(this.db, { status: 'posted' });
    return buildAccountBalances(posted, period);
  }

  /** 科目明细账：科目不存在 404；先全量滚动余额再分页（分页不能截断滚动起点） */
  async accountLedger(
    code: string,
    period: string,
    params: PageQueryParams,
  ): Promise<Page<AccountLedgerRow>> {
    if (!findAccount(code)) throw new DomainError('NOT_FOUND', `科目 ${code} 不存在`, 404);
    assertValidPeriod(period);
    const posted = await this.collectVouchers(this.db, { status: 'posted' });
    const rows = buildAccountLedger(posted, code, period);
    const start = (params.page - 1) * params.pageSize;
    return {
      items: rows.slice(start, start + params.pageSize),
      total: rows.length,
      page: params.page,
      pageSize: params.pageSize,
    };
  }

  /** 按幂等键找非 voided 自动凭证，无则 null */
  private async findBySource(
    db: DatabasePort,
    sourceType: VoucherSourceType,
    sourceId: string,
    sourceEvent: string,
  ): Promise<AccountingVoucher | null> {
    const all = await this.collectVouchers(db, { sourceType, sourceId, sourceEvent });
    return all.find((v) => v.status !== 'voided') ?? null;
  }

  /** 分页循环拉全量凭证（与 DashboardService.collectAll 同口径） */
  private async collectVouchers(
    db: DatabasePort,
    query?: VoucherListQuery,
  ): Promise<AccountingVoucher[]> {
    const all: AccountingVoucher[] = [];
    let page = 1;
    for (;;) {
      const result = await db.listVouchers({ page, pageSize: 200 }, query);
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }
}
