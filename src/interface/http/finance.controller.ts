import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseInterceptors } from '@nestjs/common';
import { CreditService } from '../../application/credit.service';
import { DomainError } from '../../domain/ports';
import { RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  type CreateCustomerFollowupRequest,
  CreateCustomerFollowupRequestSchema,
  type CreateCustomerRequest,
  CreateCustomerRequestSchema,
  type CreateInvoiceRequest,
  CreateInvoiceRequestSchema,
  type CreatePaymentVoucherRequest,
  CreatePaymentVoucherRequestSchema,
  type CreateReceiptVoucherRequest,
  CreateReceiptVoucherRequestSchema,
  type CreateVoucherRequest,
  CreateVoucherRequestSchema,
  type CreateVoucherReversalRequest,
  CreateVoucherReversalRequestSchema,
  type PageQueryParams,
  PageQueryParamsSchema,
  type TopupRequest,
  TopupRequestSchema,
  type UpdateCustomerFollowupRequest,
  UpdateCustomerFollowupRequestSchema,
  type UpdateCustomerRequest,
  UpdateCustomerRequestSchema,
  type UpdateInvoiceRequest,
  UpdateInvoiceRequestSchema,
  type UpdateLevelRuleRequest,
  UpdateLevelRuleRequestSchema,
  type UpdatePaymentVoucherRequest,
  UpdatePaymentVoucherRequestSchema,
  type UpdateReceiptVoucherRequest,
  UpdateReceiptVoucherRequestSchema,
  type UpdateVoucherRequest,
  UpdateVoucherRequestSchema,
  type VoucherListQuery,
  VoucherListQuerySchema,
} from '@erp/contracts';
import { ReceiptVoucherService } from '../../application/receipt-voucher.service';
import { PaymentVoucherService } from '../../application/payment-voucher.service';
import { CustomerService } from '../../application/customer.service';
import { InvoiceService } from '../../application/invoice.service';
import { AccountingService } from '../../application/accounting.service';
import { actorOf } from './actor';
import { AuditInterceptor } from './audit.interceptor';

/** 客户与财务：客户中心 / 收付款单 / 发票 / 总账凭证与科目余额表。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class FinanceController {
  constructor(
    private readonly credit: CreditService,
    private readonly receipts: ReceiptVoucherService,
    private readonly payments: PaymentVoucherService,
    private readonly customer: CustomerService,
    private readonly invoice: InvoiceService,
    private readonly accounting: AccountingService,
  ) {}

  /** 应收账龄按客户汇总（只读）：只列有应收或超额度的客户，口径见 CreditService */
  @RequirePermission('finance.receivables:view')
  @Get('finance/receivable-aging')
  receivableAging(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.credit.listReceivableAging(query);
  }

  /**
   * 收款单：创建 / 列表 / 详情 / PATCH（确认 / 作废 / 核销共用一个 PATCH，
   * 不再为 confirm / void / allocate 各建动作端点）。
   */
  @RequirePermission('finance.receipts:view')
  @Get('finance/receipts')
  async listReceiptVouchers(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.receipts.listReceiptVouchers(query);
  }

  @RequirePermission('finance.receipts:view')
  @Get('finance/receipts/:id')
  async getReceiptVoucher(@Param('id') id: string) {
    return this.receipts.findReceiptVoucher(id);
  }

  /**
   * 收款单核销记录明细（详情抽屉用）：GET 子资源，createdAt 升序——
   * 先核销的在前，与既有列表的倒序习惯不同，抽屉按时间线看才顺。
   */
  @RequirePermission('finance.receipts:view')
  @Get('finance/receipts/:id/allocations')
  async listReceiptAllocations(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.receipts.listAllocations(id, query);
  }

  @RequirePermission('finance.receipts:edit')
  @Post('finance/receipts')
  createReceiptVoucher(
    @Body(new ZodValidationPipe(CreateReceiptVoucherRequestSchema)) body: CreateReceiptVoucherRequest,
  ) {
    return this.receipts.createReceiptVoucher(body);
  }

  @RequirePermission('finance.receipts:edit')
  @Patch('finance/receipts/:id')
  updateReceiptVoucher(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateReceiptVoucherRequestSchema)) body: UpdateReceiptVoucherRequest,
  ) {
    return this.receipts.updateReceiptVoucher(id, body);
  }

  /** 付款单：与收款单同款（method 只有 bank / cash，无余额方式） */
  @RequirePermission('finance.payments:view')
  @Get('finance/payments')
  async listPaymentVouchers(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.payments.listPaymentVouchers(query);
  }

  @RequirePermission('finance.payments:view')
  @Get('finance/payments/:id')
  async getPaymentVoucher(@Param('id') id: string) {
    return this.payments.findPaymentVoucher(id);
  }

  /** 付款单核销记录明细（详情抽屉用）：与收款单同款，createdAt 升序。 */
  @RequirePermission('finance.payments:view')
  @Get('finance/payments/:id/allocations')
  async listPaymentAllocations(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.payments.listAllocations(id, query);
  }

  @RequirePermission('finance.payments:edit')
  @Post('finance/payments')
  createPaymentVoucher(
    @Body(new ZodValidationPipe(CreatePaymentVoucherRequestSchema)) body: CreatePaymentVoucherRequest,
  ) {
    return this.payments.createPaymentVoucher(body);
  }

  @RequirePermission('finance.payments:edit')
  @Patch('finance/payments/:id')
  updatePaymentVoucher(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdatePaymentVoucherRequestSchema)) body: UpdatePaymentVoucherRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    return this.payments.updatePaymentVoucher(id, body, actorOf(req));
  }

  @RequirePermission('finance.customers:view')
  @Get('customers')
  async customers(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.customer.listCustomers(query);
  }

  @RequirePermission('finance.customers:view')
  @Get('customers/:id')
  async getCustomer(@Param('id') id: string) {
    return this.customer.findCustomer(id);
  }

  @RequirePermission('finance.customers:edit')
  @Post('customers')
  createCustomer(
    @Body(new ZodValidationPipe(CreateCustomerRequestSchema)) body: CreateCustomerRequest,
  ) {
    return this.customer.createCustomer(body);
  }

  /** 客户编辑/停用：编码不可改，其余字段按需合并 */
  @RequirePermission('finance.customers:edit')
  @Patch('customers/:id')
  updateCustomer(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateCustomerRequestSchema)) body: UpdateCustomerRequest,
  ) {
    return this.customer.updateCustomer(id, body);
  }

  /** 客户充值：加预存款余额并记流水（RESTful：新建余额流水，返回更新后的客户） */
  @RequirePermission('finance.customers:edit')
  @Post('customers/:id/balance-txs')
  topupCustomer(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(TopupRequestSchema)) body: TopupRequest,
  ) {
    return this.customer.topupCustomer(id, body);
  }

  /** 单客户信用汇总（只读）：额度/已用/可用/应收/账龄桶/占额度订单明细；额度编辑走 PATCH customers/:id */
  @RequirePermission('finance.customers:view')
  @Get('customers/:id/credit-summary')
  customerCreditSummary(@Param('id') id: string) {
    return this.credit.getCustomerCreditSummary(id);
  }

  /** 客户余额流水：按创建时间倒序 */
  @RequirePermission('finance.customers:view')
  @Get('customers/:id/balance-txs')
  balanceTransactions(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.customer.listBalanceTransactions(id, query);
  }

  /** 客户跟进列表：按创建时间倒序 */
  @RequirePermission('finance.customers:view')
  @Get('customers/:id/followups')
  followups(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.customer.listFollowups(id, query);
  }

  /** 新建跟进记录 */
  @RequirePermission('finance.customers:edit')
  @Post('customers/:id/followups')
  createFollowup(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(CreateCustomerFollowupRequestSchema)) body: CreateCustomerFollowupRequest,
  ) {
    return this.customer.createFollowup(id, body);
  }

  /** 改跟进记录（内容/下次跟进时间/完成标记） */
  @RequirePermission('finance.customers:edit')
  @Patch('customers/followups/:id')
  updateFollowup(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateCustomerFollowupRequestSchema)) body: UpdateCustomerFollowupRequest,
  ) {
    return this.customer.updateFollowup(id, body);
  }

  /** 等级规则列表：按门槛升序（顶级路径，避免与 customers/:id 冲突） */
  @RequirePermission('finance.customers:view')
  @Get('customer-level-rules')
  levelRules() {
    return this.customer.listLevelRules();
  }

  /** 改等级门槛：只改门槛金额，不批量重评现有客户（下次订单事件时生效） */
  @RequirePermission('finance.customers:edit')
  @Patch('customer-level-rules/:level')
  updateLevelRule(
    @Param('level') level: string,
    @Body(new ZodValidationPipe(UpdateLevelRuleRequestSchema)) body: UpdateLevelRuleRequest,
  ) {
    return this.customer.updateLevelRule(level, body);
  }

  @RequirePermission('finance.invoices:view')
  @Get('invoices')
  async invoices(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.invoice.listInvoices(query);
  }

  @RequirePermission('finance.invoices:view')
  @Get('invoices/:id')
  async getInvoice(@Param('id') id: string) {
    return this.invoice.findInvoice(id);
  }

  @RequirePermission('finance.invoices:edit')
  @Post('invoices')
  createInvoice(
    @Body(new ZodValidationPipe(CreateInvoiceRequestSchema)) body: CreateInvoiceRequest,
  ) {
    return this.invoice.createInvoice(body);
  }

  /** 发票状态流转（RESTful）：开票 / 作废 / 取消共用一个 PATCH */
  @RequirePermission('finance.invoices:edit')
  @Patch('invoices/:id')
  updateInvoice(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateInvoiceRequestSchema)) body: UpdateInvoiceRequest,
  ) {
    switch (body.status) {
      case 'issued':
        return this.invoice.issueInvoice(id);
      case 'voided':
        return this.invoice.voidInvoice(id);
      case 'cancelled':
        return this.invoice.cancelInvoice(id);
    }
    throw new DomainError('INVALID_STATE', '未知的发票状态', 400);
  }

  /**
   * 总账：科目目录 / 科目余额表 / 科目明细账（finance.accounts:view），
   * 会计凭证列表 / 详情 / 手工建单 / 审核记账作废 / 红冲（finance.vouchers）。
   * period 为 all 或 YYYY-MM，缺省 all；非法期间由 service 报 400。
   */
  @RequirePermission('finance.accounts:view')
  @Get('finance/accounts')
  async listAccounts() {
    return this.accounting.listAccounts();
  }

  @RequirePermission('finance.accounts:view')
  @Get('finance/account-balances')
  async accountBalances(@Query('period') period?: string) {
    return this.accounting.accountBalances(period ?? 'all');
  }

  @RequirePermission('finance.accounts:view')
  @Get('finance/accounts/:code/ledger')
  async accountLedger(
    @Param('code') code: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
    @Query('period') period?: string,
  ) {
    return this.accounting.accountLedger(code, period ?? 'all', query);
  }

  @RequirePermission('finance.vouchers:view')
  @Get('finance/vouchers')
  async listVouchers(
    @Query(new ZodValidationPipe(VoucherListQuerySchema)) query: VoucherListQuery,
  ) {
    const { status, sourceType, ...params } = query;
    return this.accounting.listVouchers(params, {
      ...(status ? { status } : {}),
      ...(sourceType ? { sourceType } : {}),
    });
  }

  @RequirePermission('finance.vouchers:view')
  @Get('finance/vouchers/:id')
  async getVoucher(@Param('id') id: string) {
    return this.accounting.findVoucher(id);
  }

  @RequirePermission('finance.vouchers:edit')
  @Post('finance/vouchers')
  createVoucher(
    @Body(new ZodValidationPipe(CreateVoucherRequestSchema)) body: CreateVoucherRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    return this.accounting.createVoucher(body, actorOf(req).username);
  }

  @RequirePermission('finance.vouchers:edit')
  @Patch('finance/vouchers/:id')
  updateVoucher(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateVoucherRequestSchema)) body: UpdateVoucherRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    return this.accounting.updateVoucher(id, body, actorOf(req).username);
  }

  @RequirePermission('finance.vouchers:edit')
  @Post('finance/vouchers/:id/reversals')
  createVoucherReversal(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(CreateVoucherReversalRequestSchema)) body: CreateVoucherReversalRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    return this.accounting.createVoucherReversal(id, body, actorOf(req).username);
  }
}
