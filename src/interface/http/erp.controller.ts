import { randomUUID } from 'node:crypto';
import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Put, Query, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApprovalListQuerySchema,
  AuditEventListQuerySchema,
  CreateApprovalRuleRequestSchema,
  CreateCategoryRequestSchema,
  CreateCustomerFollowupRequestSchema,
  CreateCustomerRequestSchema,
  CreateExchangeRequestSchema,
  CreateInvoiceRequestSchema,
  CreateOrderRequestSchema,
  CreatePaymentVoucherRequestSchema,
  CreatePriceRequestSchema,
  CreatePrincipalRequestSchema,
  CreatePriceTierRequestSchema,
  CreatePurchaseOrderRequestSchema,
  CreateQuotationRequestSchema,
  CreateReceiptVoucherRequestSchema,
  CreateRmaRequestSchema,
  CreateShipmentRequestSchema,
  CreateSkuRequestSchema,
  CreateSpuRequestSchema,
  CreateStocktakeRequestSchema,
  CreateSupplierRequestSchema,
  CreateTransferRequestSchema,
  CreateVoucherRequestSchema,
  CreateVoucherReversalRequestSchema,
  CreateWarehouseRequestSchema,
  GoodsReceiptListQuerySchema,
  LoginRequestSchema,
  MovementListQuerySchema,
  PageQueryParamsSchema,
  PriceTierListQuerySchema,
  ReceivePurchaseOrderRequestSchema,
  ResolvePriceQuerySchema,
  RoleSchema,
  ReportQuerySchema,
  TodoListQuerySchema,
  TopupRequestSchema,
  UpdateApprovalRequestSchema,
  UpdateApprovalRuleRequestSchema,
  UpdateCategoryRequestSchema,
  UpdateCustomerFollowupRequestSchema,
  UpdateCustomerRequestSchema,
  UpdateExchangeRequestSchema,
  UpdateInvoiceRequestSchema,
  UpdateLevelRuleRequestSchema,
  UpdateLotRequestSchema,
  UpdateOrderRequestSchema,
  UpdatePaymentVoucherRequestSchema,
  UpdatePriceRequestSchema,
  UpdatePriceTierRequestSchema,
  UpdatePurchaseOrderRequestSchema,
  UpdateQuotationRequestSchema,
  UpdateReceiptVoucherRequestSchema,
  UpdateRmaRequestSchema,
  UpdateShipmentRequestSchema,
  UpdateWarehouseRequestSchema,
  UpdatePrincipalRequestSchema,
  UpdateRolePermissionsRequestSchema,
  UpdateSkuRequestSchema,
  UpdateStocktakeRequestSchema,
  UpdateSupplierRequestSchema,
  UpdateTransferRequestSchema,
  UpdateVoucherRequestSchema,
  VoucherListQuerySchema,
  type ApprovalListQuery,
  type AuditEventListQuery,
  type CreateApprovalRuleRequest,
  type CreateCategoryRequest,
  type CreateCustomerFollowupRequest,
  type CreateCustomerRequest,
  type CreateExchangeRequest,
  type CreateInvoiceRequest,
  type CreateOrderRequest,
  type CreatePaymentVoucherRequest,
  type CreatePriceRequest,
  type CreatePrincipalRequest,
  type CreatePriceTierRequest,
  type CreatePurchaseOrderRequest,
  type CreateQuotationRequest,
  type CreateReceiptVoucherRequest,
  type CreateRmaRequest,
  type CreateShipmentRequest,
  type CreateSkuRequest,
  type CreateSpuRequest,
  type CreateStocktakeRequest,
  type CreateSupplierRequest,
  type CreateTransferRequest,
  type CreateVoucherRequest,
  type CreateVoucherReversalRequest,
  type CreateWarehouseRequest,
  type GoodsReceiptListQuery,
  type LoginRequest,
  type MovementListQuery,
  type PageQueryParams,
  type PriceTierListQuery,
  type ReceivePurchaseOrderRequest,
  type ResolvePriceQuery,
  type Role,
  type ReportQuery,
  type Sku,
  type Supplier,
  type TodoListQuery,
  type TopupRequest,
  type UpdateApprovalRequest,
  type UpdateApprovalRuleRequest,
  type UpdateCategoryRequest,
  type UpdateCustomerFollowupRequest,
  type UpdateCustomerRequest,
  type UpdateExchangeRequest,
  type UpdateInvoiceRequest,
  type UpdateLevelRuleRequest,
  type UpdateLotRequest,
  type UpdateOrderRequest,
  type UpdatePaymentVoucherRequest,
  type UpdatePriceRequest,
  type UpdatePriceTierRequest,
  type UpdatePurchaseOrderRequest,
  type UpdateQuotationRequest,
  type UpdateReceiptVoucherRequest,
  type UpdateRmaRequest,
  type UpdateShipmentRequest,
  type UpdateWarehouseRequest,
  type UpdatePrincipalRequest,
  type UpdateRolePermissionsRequest,
  type UpdateSkuRequest,
  type UpdateStocktakeRequest,
  type UpdateSupplierRequest,
  type UpdateTransferRequest,
  type UpdateVoucherRequest,
  type VoucherListQuery,
} from '@erp/contracts';
import { IamService } from '../../application/iam.service';
import { PermissionService } from '../../application/permission.service';
import { QuotationService } from '../../application/quotation.service';
import { ApprovalRuleService } from '../../application/approval-rule.service';
import { AccountingService } from '../../application/accounting.service';
import { ApprovalService, type ApprovalActor } from '../../application/approval.service';
import { CategoryService } from '../../application/category.service';
import { CreditService } from '../../application/credit.service';
import { CustomerService } from '../../application/customer.service';
import { DashboardService } from '../../application/dashboard.service';
import { ExchangeService } from '../../application/exchange.service';
import { PriceTierService } from '../../application/price-tier.service';
import { ProductService } from '../../application/product.service';
import { PurchaseService } from '../../application/purchase.service';
import { RmaService } from '../../application/rma.service';
import { SalesService, TENANT_ID } from '../../application/sales.service';
import { ShipmentService } from '../../application/shipment.service';
import { InventoryService } from '../../application/inventory.service';
import { InvoiceService } from '../../application/invoice.service';
import { PaymentVoucherService } from '../../application/payment-voucher.service';
import { ReceiptVoucherService } from '../../application/receipt-voucher.service';
import { ImportService } from '../../application/import.service';
import { StocktakeService } from '../../application/stocktake.service';
import { TransferService } from '../../application/transfer.service';
import { WarehouseService } from '../../application/warehouse.service';
import { DatabasePort, DomainError } from '../../domain/ports';
import { AuditInterceptor } from './audit.interceptor';
import { Public, RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';

@Controller()
@UseInterceptors(AuditInterceptor)
export class ErpController {
  constructor(
    private readonly iam: IamService,
    private readonly permissions: PermissionService,
    private readonly sales: SalesService,
    private readonly quotations: QuotationService,
    private readonly purchase: PurchaseService,
    private readonly product: ProductService,
    private readonly category: CategoryService,
    private readonly priceTier: PriceTierService,
    private readonly warehouse: WarehouseService,
    private readonly customer: CustomerService,
    private readonly rma: RmaService,
    private readonly shipment: ShipmentService,
    private readonly invoice: InvoiceService,
    private readonly receipts: ReceiptVoucherService,
    private readonly payments: PaymentVoucherService,
    private readonly transfer: TransferService,
    private readonly stocktake: StocktakeService,
    private readonly approvalRule: ApprovalRuleService,
    private readonly exchange: ExchangeService,
    private readonly importer: ImportService,
    private readonly dashboard: DashboardService,
    private readonly db: DatabasePort,
    // 追加在末尾：旧测试手工按位置构造 controller，插中间会错位；缺省时自建（与各 service 同款）
    private readonly approvals: ApprovalService = new ApprovalService(db),
    private readonly credit: CreditService = new CreditService(db),
    private readonly inventory: InventoryService = new InventoryService(db),
    private readonly accounting: AccountingService = new AccountingService(db),
  ) {}

  @Public()
  @Get('health')
  health() {
    return { status: 'ok', service: 'erp-api', mode: process.env.DESKTOP_MODE ?? 'demo' };
  }

  /** 仪表盘汇总：聚合页不再拉全量列表 */
  @RequirePermission('workbench.overview:view')
  @Get('dashboard/overview')
  overview() {
    return this.dashboard.getOverview();
  }

  @RequirePermission('report.analysis:view')
  @Get('dashboard/report')
  report(
    @Query(new ZodValidationPipe(ReportQuerySchema)) query: ReportQuery,
  ) {
    return this.dashboard.getReport(query.range);
  }

  @RequirePermission('report.analysis:view')
  @Get('dashboard/purchase-report')
  purchaseReport(
    @Query(new ZodValidationPipe(ReportQuerySchema)) query: ReportQuery,
  ) {
    return this.dashboard.getPurchaseReport(query.range);
  }

  @RequirePermission('workbench.todo:view')
  @Get('dashboard/todos')
  todos(
    @Query(new ZodValidationPipe(TodoListQuerySchema)) query: TodoListQuery,
  ) {
    return this.dashboard.listTodos(query);
  }

  @RequirePermission('finance.receivables:view')
  @Get('dashboard/finance-summary')
  financeSummary() {
    return this.dashboard.getFinanceSummary();
  }

  @RequirePermission('finance.receivables:view')
  @Get('dashboard/receivables')
  receivables(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.dashboard.listReceivables(query);
  }

  @RequirePermission('finance.receivables:view')
  @Get('dashboard/payables')
  payables(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.dashboard.listPayables(query);
  }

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

  @RequirePermission('system.users:view', 'system.approval-rules:view', 'system.permissions:view')
  @Get('dashboard/recent-activity')
  recentActivity() {
    return this.dashboard.getRecentActivity();
  }

  @RequirePermission('stock.flow:view')
  @Get('dashboard/movements')
  movements(
    @Query(new ZodValidationPipe(MovementListQuerySchema)) query: MovementListQuery,
  ) {
    return this.dashboard.listMovements(query);
  }

  @Public()
  @Post('auth/login')
  login(@Body(new ZodValidationPipe(LoginRequestSchema)) body: LoginRequest) {
    return this.iam.login(body);
  }

  @Get('users/me')
  me(@Headers('authorization') authorization?: string) {
    return this.iam.currentUser(authorization);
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

  @RequirePermission('purchase.suppliers:view')
  @Get('purchase/suppliers')
  async suppliers(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.db.listSuppliers(query);
  }

  @RequirePermission('purchase.suppliers:edit')
  @Post('purchase/suppliers')
  async createSupplier(
    @Body(new ZodValidationPipe(CreateSupplierRequestSchema)) body: CreateSupplierRequest,
  ) {
    const supplier: Supplier = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      code: body.code,
      name: body.name,
      ...(body.contact ? { contact: body.contact } : {}),
      ...(body.phone ? { phone: body.phone } : {}),
      rating: body.rating,
      enabled: true,
    };
    await this.db.saveSupplier(supplier);
    return supplier;
  }

  /** 供应商编辑/停用：saveSupplier 本来就是 upsert，直接合并后保存 */
  @RequirePermission('purchase.suppliers:edit')
  @Patch('purchase/suppliers/:id')
  async updateSupplier(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateSupplierRequestSchema)) body: UpdateSupplierRequest,
  ) {
    const found = await this.db.findSupplier(id);
    if (!found) throw new DomainError('NOT_FOUND', `供应商 ${id} 不存在`, 404);
    const merged: Supplier = {
      ...found,
      name: body.name ?? found.name,
      contact: body.contact ?? found.contact,
      phone: body.phone ?? found.phone,
      rating: body.rating ?? found.rating,
      enabled: body.enabled ?? found.enabled,
    };
    await this.db.saveSupplier(merged);
    return merged;
  }

  @RequirePermission('purchase.orders:view')
  @Get('purchase/orders')
  async purchaseOrders(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.purchase.listPurchaseOrders(query);
  }

  @RequirePermission('purchase.orders:edit')
  @Post('purchase/orders')
  createPurchaseOrder(
    @Body(new ZodValidationPipe(CreatePurchaseOrderRequestSchema)) body: CreatePurchaseOrderRequest,
  ) {
    return this.purchase.createPurchaseOrder(body);
  }

  /**
   * 采购单状态流转（RESTful）：提交 / 审核 / 驳回 / 取消共用一个 PATCH，
   * 不再为各动作建端点。service 层方法不动，只换 HTTP 层；审批 403 门槛
   * 在 service 内（roles 照旧传过去）。
   */
  @RequirePermission('purchase.orders:edit')
  @Patch('purchase/orders/:id')
  updatePurchaseOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdatePurchaseOrderRequestSchema)) body: UpdatePurchaseOrderRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    switch (body.status) {
      case 'submitted':
        return this.purchase.submitPurchaseOrder(id);
      case 'approved':
        return this.purchase.approvePurchaseOrder(id, req?.user?.roles ?? [], actorOf(req), body.comment);
      case 'rejected':
        return this.purchase.rejectPurchaseOrder(id, body.reason!, actorOf(req));
      case 'cancelled':
        return this.purchase.cancelPurchaseOrder(id);
    }
    throw new DomainError('INVALID_STATE', '未知的采购订单状态', 400);
  }

  /**
   * 采购入库（唯一不走 PATCH 的行）：入库目标状态由 service 按收满与否派生
   * （全收满 → received，否则 → partially_received），客户端事先算不对；
   * 故单独 POST /purchase/receipts，body { purchaseOrderId, lines? }，
   * lines 缺省 = 整单收完。service 先跑状态守卫再处理 lines。
   */
  @RequirePermission('purchase.receipts:edit')
  @Post('purchase/receipts')
  receivePurchaseOrder(
    @Body(new ZodValidationPipe(ReceivePurchaseOrderRequestSchema)) body: ReceivePurchaseOrderRequest,
  ) {
    return this.purchase.receivePurchaseOrder(body.purchaseOrderId, body);
  }

  @RequirePermission('purchase.receipts:view')
  @Get('purchase/receipts')
  purchaseReceipts(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
    @Query(new ZodValidationPipe(GoodsReceiptListQuerySchema)) filter: GoodsReceiptListQuery,
  ) {
    return this.purchase.listReceipts(query, filter.purchaseOrderId);
  }

  @RequirePermission('purchase.receipts:view')
  @Get('purchase/receipts/:id')
  async purchaseReceipt(@Param('id') id: string) {
    const receipt = await this.purchase.findReceipt(id);
    if (!receipt) throw new DomainError('NOT_FOUND', `入库单 ${id} 不存在`, 404);
    return receipt;
  }

  @RequirePermission('system.users:view')
  @Get('iam/principals')
  async principals(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.iam.listPrincipals(query);
  }

  @RequirePermission('system.users:edit')
  @Post('iam/principals')
  createPrincipal(
    @Body(new ZodValidationPipe(CreatePrincipalRequestSchema)) body: CreatePrincipalRequest,
  ) {
    return this.iam.createPrincipal(body);
  }

  /** 改用户：姓名 / 角色 / 密码按需改，用户名不可改 */
  @RequirePermission('system.users:edit')
  @Patch('iam/principals/:id')
  updatePrincipal(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdatePrincipalRequestSchema)) body: UpdatePrincipalRequest,
  ) {
    return this.iam.updatePrincipal(id, body);
  }

  /** 角色权限：仅 admin 可看；无库记录时返回代码默认并标 isDefault */
  @RequirePermission('system.permissions:view')
  @Get('iam/roles/:role/permissions')
  rolePermissions(@Param('role') role: string) {
    return this.permissions.getRolePermissions(this.parseRole(role));
  }

  /** 当前登录账号的生效权限：供前端菜单/按钮用；任意登录账号可调 */
  @RequirePermission()
  @Get('iam/me/permissions')
  async myPermissions(@Headers('authorization') authorization?: string) {
    const principal = await this.iam.currentUser(authorization);
    return { permissions: await this.permissions.getMyPermissions(principal.roles) };
  }

  /** 改角色权限：全量替换；admin 不可改（恒为全部） */
  @RequirePermission('system.permissions:edit')
  @Put('iam/roles/:role/permissions')
  updateRolePermissions(
    @Param('role') role: string,
    @Body(new ZodValidationPipe(UpdateRolePermissionsRequestSchema)) body: UpdateRolePermissionsRequest,
  ) {
    return this.permissions.saveRolePermissions(this.parseRole(role), body.permissions);
  }

  private parseRole(role: string) {
    const parsed = RoleSchema.safeParse(role);
    if (!parsed.success) throw new DomainError('INVALID_STATE', `无效的角色 ${role}`, 400);
    return parsed.data;
  }

  @RequirePermission('product.list:view')
  @Get('products/spus')
  async spus(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.product.listSpus(query);
  }

  /** 新建 SPU：空库建不出第一个商品的死锁口子（前端在新建商品弹窗旁给入口） */
  @RequirePermission('product.list:edit')
  @Post('products/spus')
  createSpu(
    @Body(new ZodValidationPipe(CreateSpuRequestSchema)) body: CreateSpuRequest,
  ) {
    return this.product.createSpu(body);
  }

  @RequirePermission('product.list:view')
  @Get('products/skus')
  async skus(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.db.listSkus(query);
  }

  @RequirePermission('product.list:edit')
  @Post('products/skus')
  createSku(
    @Body(new ZodValidationPipe(CreateSkuRequestSchema)) body: CreateSkuRequest,
  ) {
    return this.product.createSku(body);
  }

  /** SKU 编辑/上下架：照抄供应商内联模式，找不到报 404 */
  @RequirePermission('product.list:edit')
  @Patch('products/skus/:id')
  async updateSku(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateSkuRequestSchema)) body: UpdateSkuRequest,
  ) {
    const found = await this.db.findSku(id);
    if (!found) throw new DomainError('NOT_FOUND', `SKU ${id} 不存在`, 404);
    const merged: Sku = {
      ...found,
      spec: body.spec ?? found.spec,
      unit: body.unit ?? found.unit,
      enabled: body.enabled ?? found.enabled,
    };
    // cost 传 null 表示清除成本价（回未维护），须用 !== undefined 判，不能用 ??（null 会被 ?? 吞掉）
    if (body.cost !== undefined) merged.cost = body.cost;
    await this.db.saveSku(merged);
    return merged;
  }

  @RequirePermission('product.prices:view')
  @Get('products/prices')
  async prices(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.product.listPrices(query);
  }

  @RequirePermission('product.prices:edit')
  @Post('products/prices')
  createPrice(
    @Body(new ZodValidationPipe(CreatePriceRequestSchema)) body: CreatePriceRequest,
  ) {
    return this.product.createPrice(body);
  }

  /** 改价：只改金额与/或截止时间 */
  @RequirePermission('product.prices:edit')
  @Patch('products/prices/:id')
  updatePrice(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdatePriceRequestSchema)) body: UpdatePriceRequest,
  ) {
    return this.product.updatePrice(id, body);
  }

  @RequirePermission('product.categories:view')
  @Get('product/categories')
  async categoryTree() {
    return this.category.listTree();
  }

  @RequirePermission('product.categories:edit')
  @Post('product/categories')
  createCategory(
    @Body(new ZodValidationPipe(CreateCategoryRequestSchema)) body: CreateCategoryRequest,
  ) {
    return this.category.createCategory(body);
  }

  @RequirePermission('product.categories:edit')
  @Patch('product/categories/:id')
  updateCategory(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateCategoryRequestSchema)) body: UpdateCategoryRequest,
  ) {
    return this.category.updateCategory(id, body);
  }

  @RequirePermission('product.categories:edit')
  @Delete('product/categories/:id')
  async deleteCategory(@Param('id') id: string) {
    await this.category.deleteCategory(id);
    return { deleted: true };
  }

  @RequirePermission('product.prices:view')
  @Get('products/price-tiers')
  async priceTiers(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
    @Query(new ZodValidationPipe(PriceTierListQuerySchema)) filter: PriceTierListQuery,
  ) {
    return this.priceTier.listPriceTiers(query, filter.skuId);
  }

  @RequirePermission('product.prices:view')
  @Get('products/price-tiers/resolve')
  async resolvePrice(
    @Query(new ZodValidationPipe(ResolvePriceQuerySchema)) query: ResolvePriceQuery,
  ) {
    return this.priceTier.resolvePrice(query.skuId, query.quantity, query.channelCode ?? 'DIRECT');
  }

  @RequirePermission('product.prices:edit')
  @Post('products/price-tiers')
  createPriceTier(
    @Body(new ZodValidationPipe(CreatePriceTierRequestSchema)) body: CreatePriceTierRequest,
  ) {
    return this.priceTier.createPriceTier(body);
  }

  @RequirePermission('product.prices:edit')
  @Patch('products/price-tiers/:id')
  updatePriceTier(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdatePriceTierRequestSchema)) body: UpdatePriceTierRequest,
  ) {
    return this.priceTier.updatePriceTier(id, body);
  }

  @RequirePermission('product.prices:edit')
  @Delete('products/price-tiers/:id')
  async deletePriceTier(@Param('id') id: string) {
    await this.priceTier.deletePriceTier(id);
    return { deleted: true };
  }

  @RequirePermission('stock.warehouses:view')
  @Get('stock/warehouses')
  async warehouses(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.warehouse.listWarehouses(query);
  }

  @RequirePermission('stock.warehouses:edit')
  @Post('stock/warehouses')
  createWarehouse(
    @Body(new ZodValidationPipe(CreateWarehouseRequestSchema)) body: CreateWarehouseRequest,
  ) {
    return this.warehouse.createWarehouse(body);
  }

  @RequirePermission('stock.warehouses:edit')
  @Patch('stock/warehouses/:id')
  updateWarehouse(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateWarehouseRequestSchema)) body: UpdateWarehouseRequest,
  ) {
    return this.warehouse.updateWarehouse(id, body);
  }

  @RequirePermission('stock.lots:view')
  @Get('inventory/lots')
  async lots(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.db.listLots(query);
  }

  /** 批次到期日补录/修正：body.expiryDate 传日期串设为该日、传 null 清除为无期限；批次不存在 404 */
  @RequirePermission('stock.lots:edit')
  @Patch('inventory/lots/:id')
  async updateLot(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateLotRequestSchema)) body: UpdateLotRequest,
  ) {
    return this.inventory.updateLot(id, body);
  }

  /** 批次占用明细：该批被哪些订单占了多少（createdAt 升序）；批次不存在 404 */
  @RequirePermission('stock.lots:view')
  @Get('inventory/lots/:id/reservations')
  async lotReservations(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    const lot = await this.db.findLot(id);
    if (!lot) throw new DomainError('NOT_FOUND', `批次 ${id} 不存在`, 404);
    return this.db.listReservations(query, { lotId: id });
  }

  @RequirePermission('sales.orders:view')
  @Get('sales/orders')
  async orders(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.sales.listOrders(query);
  }

  /** 订单占用明细：该单逐批占了哪些仓/批（createdAt 升序即占用顺序）；订单不存在 404 */
  @RequirePermission('sales.orders:view')
  @Get('sales/orders/:id/reservations')
  async orderReservations(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    const order = await this.db.findOrder(id);
    if (!order) throw new DomainError('NOT_FOUND', `订单 ${id} 不存在`, 404);
    return this.db.listReservations(query, { orderId: id });
  }

  @RequirePermission('sales.orders:edit')
  @Post('sales/orders')
  async createOrder(
    @Body(new ZodValidationPipe(CreateOrderRequestSchema)) body: CreateOrderRequest,
    @Req() req: { user?: { roles?: string[] } },
  ) {
    if (body.quotationId !== undefined) {
      // 报价单转订单：行与客户取自报价单本身；转单另查报价单权限
      // （旧 convert 端点的 sales.quotations:edit），无则 403
      const granted = await this.permissions.resolvePermissions((req.user?.roles ?? []) as Role[]);
      if (!this.permissions.hasPermission(granted, 'sales.quotations:edit')) {
        throw new DomainError('FORBIDDEN', '当前角色没有该操作的权限', 403);
      }
      const converted = await this.quotations.convertQuotation(body.quotationId);
      await this.syncCustomerLevel(converted.customerId);
      return converted;
    }
    const order = await this.sales.createOrder(body);
    await this.syncCustomerLevel(order.customerId);
    return order;
  }

  /**
   * 销售订单状态流转（RESTful）：确认 / 履约 / 取消共用一个 PATCH。
   * paid → confirmed 回退边只可由收款单作废触发（带前置条件），客户端
   * PATCH 不可直达：当前 paid + 目标 confirmed 直接 409，不走通用分发。
   */
  @RequirePermission('sales.orders:edit')
  @Patch('sales/orders/:id')
  async updateOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateOrderRequestSchema)) body: UpdateOrderRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    if (body.status === 'confirmed') {
      const current = await this.db.findOrder(id);
      if (current?.status === 'paid') {
        throw new DomainError('INVALID_STATE', '已付款订单不可直接回退到已确认', 409);
      }
    }
    switch (body.status) {
      case 'confirmed':
        return this.sales.confirmOrder(id, actorOf(req));
      case 'fulfilled':
        return this.sales.fulfillOrder(id);
      case 'cancelled': {
        const order = await this.sales.cancelOrder(id);
        await this.syncCustomerLevel(order.customerId);
        return order;
      }
    }
    throw new DomainError('INVALID_STATE', '未知的销售订单状态', 400);
  }

  /** 报价单：建报价不占库存；转单时复用销售订单建单逻辑 */
  @RequirePermission('sales.quotations:view')
  @Get('sales/quotations')
  async listQuotations(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.quotations.listQuotations(query);
  }

  @RequirePermission('sales.quotations:view')
  @Get('sales/quotations/:id')
  async getQuotation(@Param('id') id: string) {
    return this.quotations.findQuotation(id);
  }

  @RequirePermission('sales.quotations:edit')
  @Post('sales/quotations')
  createQuotation(
    @Body(new ZodValidationPipe(CreateQuotationRequestSchema)) body: CreateQuotationRequest,
  ) {
    return this.quotations.createQuotation(body);
  }

  /**
   * 报价单更新（RESTful）：PATCH 既改状态（发送 / 确认 / 失效）也改字段
   * （客户 / 行）；schema 规定两者互斥。字段编辑仍仅草稿可改，走状态机
   * 的是状态分支。service 的 priceLines 要求 lines 必传，未带 lines 的
   * 纯改客户 PATCH 在此用报价单现有的行补齐，service 不动。
   */
  @RequirePermission('sales.quotations:edit')
  @Patch('sales/quotations/:id')
  async updateQuotation(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateQuotationRequestSchema)) body: UpdateQuotationRequest,
  ) {
    if (body.status !== undefined) {
      switch (body.status) {
        case 'sent':
          return this.quotations.sendQuotation(id);
        case 'confirmed':
          return this.quotations.confirmQuotation(id);
        case 'expired':
          return this.quotations.expireQuotation(id);
      }
      throw new DomainError('INVALID_STATE', '未知的报价单状态', 400);
    }
    const lines =
      body.lines ??
      (await this.quotations.findQuotation(id)).lines.map((l) => ({ skuId: l.skuId, quantity: l.quantity }));
    return this.quotations.updateQuotation(id, { ...body, lines });
  }

  /**
   * 订单新建/取消后按累计消费重评客户等级：派生数据，失败只记日志，
   * 绝不影响主单据的响应。
   */
  private async syncCustomerLevel(customerId?: string | null) {
    if (!customerId) return;
    try {
      await this.customer.reevaluateLevel(customerId);
    } catch (error) {
      console.warn(`[customer-level] reevaluate failed for ${customerId}:`, error);
    }
  }

  @RequirePermission('sales.rma:view')
  @Get('rmas')
  async rmas(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.rma.listRmas(query);
  }

  @RequirePermission('sales.rma:view')
  @Get('rmas/:id')
  async getRma(@Param('id') id: string) {
    return this.rma.findRma(id);
  }

  @RequirePermission('sales.rma:edit')
  @Post('rmas')
  createRma(
    @Body(new ZodValidationPipe(CreateRmaRequestSchema)) body: CreateRmaRequest,
  ) {
    return this.rma.createRma(body);
  }

  /** 退货单状态流转（RESTful）：审核 / 驳回 / 收货 / 退款 / 取消共用一个 PATCH */
  @RequirePermission('sales.rma:edit')
  @Patch('rmas/:id')
  updateRma(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateRmaRequestSchema)) body: UpdateRmaRequest,
  ) {
    switch (body.status) {
      case 'approved':
        return this.rma.approveRma(id);
      case 'rejected':
        return this.rma.rejectRma(id, body.reason!);
      case 'received':
        return this.rma.receiveRma(id);
      case 'refunded':
        return this.rma.refundRma(id);
      case 'cancelled':
        return this.rma.cancelRma(id);
    }
    throw new DomainError('INVALID_STATE', '未知的退货单状态', 400);
  }

  /** 审批流配置（第 8 批）：v1 只有采购单门槛一条规则 */
  @RequirePermission('system.approval-rules:view')
  @Get('approval-rules')
  async approvalRules() {
    return this.approvalRule.listApprovalRules();
  }

  @RequirePermission('system.approval-rules:edit')
  @Patch('approval-rules/:id')
  updateApprovalRule(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateApprovalRuleRequestSchema)) body: UpdateApprovalRuleRequest,
  ) {
    return this.approvalRule.updateApprovalRule(id, body);
  }

  @RequirePermission('system.approval-rules:edit')
  @Post('approval-rules')
  createApprovalRule(
    @Body(new ZodValidationPipe(CreateApprovalRuleRequestSchema)) body: CreateApprovalRuleRequest,
  ) {
    return this.approvalRule.createApprovalRule(body);
  }

  /**
   * 待我审批（审批实例）：列表 / 详情 / 记录时间线 / PATCH 通过或驳回（RESTful，零动作端点）。
   * mine=true 只看当前登录账号能审的当前级。
   */
  @RequirePermission('workbench.approvals:view')
  @Get('approvals')
  async listApprovals(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
    @Query(new ZodValidationPipe(ApprovalListQuerySchema)) filter: ApprovalListQuery,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    return this.approvals.listForActor(actorOf(req), filter, query);
  }

  @RequirePermission('workbench.approvals:view')
  @Get('approvals/:id')
  async getApproval(@Param('id') id: string) {
    return this.approvals.getInstance(id);
  }

  @RequirePermission('workbench.approvals:view')
  @Get('approvals/:id/records')
  async listApprovalRecords(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.approvals.listRecords(id, query);
  }

  @RequirePermission('workbench.approvals:edit')
  @Patch('approvals/:id')
  updateApproval(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateApprovalRequestSchema)) body: UpdateApprovalRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    return this.approvals.updateApproval(id, actorOf(req), body);
  }

  /** 换货单（第 8 批）：退一个 SKU、换入另一个 SKU */
  @RequirePermission('sales.exchanges:view')
  @Get('sales/exchanges')
  async exchanges(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.exchange.listExchanges(query);
  }

  @RequirePermission('sales.exchanges:view')
  @Get('sales/exchanges/:id')
  async getExchange(@Param('id') id: string) {
    return this.exchange.findExchange(id);
  }

  @RequirePermission('sales.exchanges:edit')
  @Post('sales/exchanges')
  createExchange(
    @Body(new ZodValidationPipe(CreateExchangeRequestSchema)) body: CreateExchangeRequest,
  ) {
    return this.exchange.createExchange(body);
  }

  /** 换货单状态流转（RESTful）：审核 / 驳回 / 收货 / 换货完成 / 取消共用一个 PATCH */
  @RequirePermission('sales.exchanges:edit')
  @Patch('sales/exchanges/:id')
  updateExchange(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateExchangeRequestSchema)) body: UpdateExchangeRequest,
  ) {
    switch (body.status) {
      case 'approved':
        return this.exchange.approveExchange(id);
      case 'rejected':
        return this.exchange.rejectExchange(id, body.reason!);
      case 'received':
        return this.exchange.receiveExchange(id);
      case 'exchanged':
        return this.exchange.completeExchange(id);
      case 'cancelled':
        return this.exchange.cancelExchange(id);
    }
    throw new DomainError('INVALID_STATE', '未知的换货单状态', 400);
  }

  /**
   * CSV 导入（第 8 批）：multipart 文件上传（FileInterceptor，multer 是
   * @nestjs/platform-express 的自带依赖）。无文件 400；单行坏不影响整批，
   * 汇总在返回体里（created / skipped / errors）。
   */
  @RequirePermission('finance.customers:edit')
  @Post('import/customers')
  @UseInterceptors(FileInterceptor('file'))
  async importCustomers(@UploadedFile() file?: { buffer: Buffer }) {
    if (!file) throw new DomainError('INVALID_STATE', '请上传 CSV 文件', 400);
    return this.importer.importCustomers(file.buffer);
  }

  @RequirePermission('stock.transfer:edit')
  @Post('import/stocktake')
  @UseInterceptors(FileInterceptor('file'))
  async importStocktakes(@UploadedFile() file?: { buffer: Buffer }) {
    if (!file) throw new DomainError('INVALID_STATE', '请上传 CSV 文件', 400);
    return this.importer.importStocktakes(file.buffer);
  }

  @RequirePermission('product.list:edit')
  @Post('import/products')
  @UseInterceptors(FileInterceptor('file'))
  async importProducts(@UploadedFile() file?: { buffer: Buffer }) {
    if (!file) throw new DomainError('INVALID_STATE', '请上传 CSV 文件', 400);
    return this.importer.importProducts(file.buffer);
  }

  @RequirePermission('purchase.suppliers:edit')
  @Post('import/suppliers')
  @UseInterceptors(FileInterceptor('file'))
  async importSuppliers(@UploadedFile() file?: { buffer: Buffer }) {
    if (!file) throw new DomainError('INVALID_STATE', '请上传 CSV 文件', 400);
    return this.importer.importSuppliers(file.buffer);
  }

  @RequirePermission('sales.shipments:view')
  @Get('shipments')
  async shipments(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.shipment.listShipments(query);
  }

  @RequirePermission('sales.shipments:view')
  @Get('shipments/:id')
  async getShipment(@Param('id') id: string) {
    return this.shipment.findShipment(id);
  }

  @RequirePermission('sales.shipments:edit')
  @Post('shipments')
  createShipment(
    @Body(new ZodValidationPipe(CreateShipmentRequestSchema)) body: CreateShipmentRequest,
  ) {
    return this.shipment.createShipment(body);
  }

  /** 发货单状态流转（RESTful）：拣货 / 打包 / 发货 / 送达 / 取消共用一个 PATCH */
  @RequirePermission('sales.shipments:edit')
  @Patch('shipments/:id')
  updateShipment(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateShipmentRequestSchema)) body: UpdateShipmentRequest,
  ) {
    switch (body.status) {
      case 'picking':
        return this.shipment.pickShipment(id);
      case 'packed':
        return this.shipment.packShipment(id);
      case 'shipped':
        return this.shipment.shipShipment(id, { carrier: body.carrier!, trackingNo: body.trackingNo! });
      case 'delivered':
        return this.shipment.deliverShipment(id);
      case 'cancelled':
        return this.shipment.cancelShipment(id);
    }
    throw new DomainError('INVALID_STATE', '未知的发货单状态', 400);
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

  @RequirePermission('stock.transfer:view')
  @Get('transfers')
  async transfers(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.transfer.listTransfers(query);
  }

  @RequirePermission('stock.transfer:view')
  @Get('transfers/:id')
  async getTransfer(@Param('id') id: string) {
    return this.transfer.findTransfer(id);
  }

  @RequirePermission('stock.transfer:edit')
  @Post('transfers')
  createTransfer(
    @Body(new ZodValidationPipe(CreateTransferRequestSchema)) body: CreateTransferRequest,
  ) {
    return this.transfer.createTransfer(body);
  }

  /** 调拨单状态流转（RESTful）：提交 / 审核 / 驳回 / 完成 / 取消共用一个 PATCH */
  @RequirePermission('stock.transfer:edit')
  @Patch('transfers/:id')
  updateTransfer(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateTransferRequestSchema)) body: UpdateTransferRequest,
  ) {
    switch (body.status) {
      case 'submitted':
        return this.transfer.submitTransfer(id);
      case 'approved':
        return this.transfer.approveTransfer(id);
      case 'rejected':
        return this.transfer.rejectTransfer(id, body.reason!);
      case 'completed':
        return this.transfer.completeTransfer(id);
      case 'cancelled':
        return this.transfer.cancelTransfer(id);
    }
    throw new DomainError('INVALID_STATE', '未知的调拨单状态', 400);
  }

  @RequirePermission('stock.transfer:view')
  @Get('stocktakes')
  async stocktakes(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.stocktake.listStocktakes(query);
  }

  @RequirePermission('stock.transfer:view')
  @Get('stocktakes/:id')
  async getStocktake(@Param('id') id: string) {
    return this.stocktake.findStocktake(id);
  }

  @RequirePermission('stock.transfer:edit')
  @Post('stocktakes')
  createStocktake(
    @Body(new ZodValidationPipe(CreateStocktakeRequestSchema)) body: CreateStocktakeRequest,
  ) {
    return this.stocktake.createStocktake(body);
  }

  /** 盘点单状态流转（RESTful）：确认 / 取消共用一个 PATCH */
  @RequirePermission('stock.transfer:edit')
  @Patch('stocktakes/:id')
  updateStocktake(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateStocktakeRequestSchema)) body: UpdateStocktakeRequest,
  ) {
    switch (body.status) {
      case 'confirmed':
        return this.stocktake.confirmStocktake(id);
      case 'cancelled':
        return this.stocktake.cancelStocktake(id);
    }
    throw new DomainError('INVALID_STATE', '未知的盘点单状态', 400);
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

  /** 操作审计日志列表：entity 精确过滤、action 子串过滤；只读，不记审计 */
  @RequirePermission('system.audit:view')
  @Get('audit/events')
  async auditEvents(
    @Query(new ZodValidationPipe(AuditEventListQuerySchema)) query: AuditEventListQuery,
  ) {
    return this.db.listAuditEvents(query);
  }
}

/** req.user（auth.guard 写入 username + roles）→ 审批 actor */
function actorOf(req?: { user?: { username?: string; roles?: string[] } }): ApprovalActor {
  return {
    username: req?.user?.username ?? 'system',
    roles: (req?.user?.roles ?? []) as Role[],
  };
}
