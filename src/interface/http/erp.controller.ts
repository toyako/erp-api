import { randomUUID } from 'node:crypto';
import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Put, Query, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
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
  CreateWarehouseRequestSchema,
  GoodsReceiptListQuerySchema,
  LoginRequestSchema,
  MovementListQuerySchema,
  PageQueryParamsSchema,
  PriceTierListQuerySchema,
  ReceivePurchaseOrderRequestSchema,
  RejectPurchaseOrderRequestSchema,
  ResolvePriceQuerySchema,
  RoleSchema,
  RejectExchangeRequestSchema,
  RejectRmaRequestSchema,
  RejectTransferRequestSchema,
  ReportQuerySchema,
  ShipShipmentRequestSchema,
  TodoListQuerySchema,
  TopupRequestSchema,
  UpdateApprovalRuleRequestSchema,
  UpdateCategoryRequestSchema,
  UpdateCustomerFollowupRequestSchema,
  UpdateCustomerRequestSchema,
  UpdateLevelRuleRequestSchema,
  UpdatePaymentVoucherRequestSchema,
  UpdatePriceRequestSchema,
  UpdatePriceTierRequestSchema,
  UpdateQuotationRequestSchema,
  UpdateReceiptVoucherRequestSchema,
  UpdateWarehouseRequestSchema,
  UpdatePrincipalRequestSchema,
  UpdateRolePermissionsRequestSchema,
  UpdateSkuRequestSchema,
  UpdateSupplierRequestSchema,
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
  type CreateWarehouseRequest,
  type GoodsReceiptListQuery,
  type LoginRequest,
  type MovementListQuery,
  type PageQueryParams,
  type PriceTierListQuery,
  type ReceivePurchaseOrderRequest,
  type RejectPurchaseOrderRequest,
  type ResolvePriceQuery,
  type RejectExchangeRequest,
  type RejectRmaRequest,
  type RejectTransferRequest,
  type ReportQuery,
  type ShipShipmentRequest,
  type Sku,
  type Supplier,
  type TodoListQuery,
  type TopupRequest,
  type UpdateApprovalRuleRequest,
  type UpdateCategoryRequest,
  type UpdateCustomerFollowupRequest,
  type UpdateCustomerRequest,
  type UpdateLevelRuleRequest,
  type UpdatePaymentVoucherRequest,
  type UpdatePriceRequest,
  type UpdatePriceTierRequest,
  type UpdateQuotationRequest,
  type UpdateReceiptVoucherRequest,
  type UpdateWarehouseRequest,
  type UpdatePrincipalRequest,
  type UpdateRolePermissionsRequest,
  type UpdateSkuRequest,
  type UpdateSupplierRequest,
} from '@erp/contracts';
import { IamService } from '../../application/iam.service';
import { PermissionService } from '../../application/permission.service';
import { QuotationService } from '../../application/quotation.service';
import { ApprovalRuleService } from '../../application/approval-rule.service';
import { CategoryService } from '../../application/category.service';
import { CustomerService } from '../../application/customer.service';
import { DashboardService } from '../../application/dashboard.service';
import { ExchangeService } from '../../application/exchange.service';
import { PriceTierService } from '../../application/price-tier.service';
import { ProductService } from '../../application/product.service';
import { PurchaseService } from '../../application/purchase.service';
import { RmaService } from '../../application/rma.service';
import { SalesService, TENANT_ID } from '../../application/sales.service';
import { ShipmentService } from '../../application/shipment.service';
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
  ) {
    return this.payments.updatePaymentVoucher(id, body);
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

  /** 客户充值：加预存款余额并记流水 */
  @RequirePermission('finance.customers:edit')
  @Post('customers/:id/topup')
  topupCustomer(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(TopupRequestSchema)) body: TopupRequest,
  ) {
    return this.customer.topupCustomer(id, body);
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

  @RequirePermission('purchase.orders:edit')
  @Post('purchase/orders/:id/submit')
  submitPurchaseOrder(@Param('id') id: string) {
    return this.purchase.submitPurchaseOrder(id);
  }

  @RequirePermission('purchase.orders:edit')
  @Post('purchase/orders/:id/approve')
  approvePurchaseOrder(
    @Param('id') id: string,
    @Req() req: { user?: { roles?: string[] } },
  ) {
    return this.purchase.approvePurchaseOrder(id, req.user?.roles ?? []);
  }

  @RequirePermission('purchase.orders:edit')
  @Post('purchase/orders/:id/reject')
  rejectPurchaseOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RejectPurchaseOrderRequestSchema)) body: RejectPurchaseOrderRequest,
  ) {
    return this.purchase.rejectPurchaseOrder(id, body.reason);
  }

  @RequirePermission('purchase.orders:edit')
  @Post('purchase/orders/:id/receive')
  receivePurchaseOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ReceivePurchaseOrderRequestSchema)) body: ReceivePurchaseOrderRequest,
  ) {
    return this.purchase.receivePurchaseOrder(id, body);
  }

  @RequirePermission('purchase.orders:edit')
  @Post('purchase/orders/:id/cancel')
  cancelPurchaseOrder(@Param('id') id: string) {
    return this.purchase.cancelPurchaseOrder(id);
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

  @RequirePermission('sales.orders:view')
  @Get('sales/orders')
  async orders(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.sales.listOrders(query);
  }

  @RequirePermission('sales.orders:edit')
  @Post('sales/orders')
  async createOrder(
    @Body(new ZodValidationPipe(CreateOrderRequestSchema)) body: CreateOrderRequest,
  ) {
    const order = await this.sales.createOrder(body);
    await this.syncCustomerLevel(order.customerId);
    return order;
  }

  @RequirePermission('sales.orders:edit')
  @Post('sales/orders/:id/fulfill')
  fulfill(@Param('id') id: string) {
    return this.sales.fulfillOrder(id);
  }

  @RequirePermission('sales.orders:edit')
  @Post('sales/orders/:id/confirm')
  confirm(@Param('id') id: string) {
    return this.sales.confirmOrder(id);
  }

  @RequirePermission('sales.orders:edit')
  @Post('sales/orders/:id/cancel')
  async cancel(@Param('id') id: string) {
    const order = await this.sales.cancelOrder(id);
    await this.syncCustomerLevel(order.customerId);
    return order;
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

  @RequirePermission('sales.quotations:edit')
  @Put('sales/quotations/:id')
  updateQuotation(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateQuotationRequestSchema)) body: UpdateQuotationRequest,
  ) {
    return this.quotations.updateQuotation(id, body);
  }

  @RequirePermission('sales.quotations:edit')
  @Post('sales/quotations/:id/send')
  sendQuotation(@Param('id') id: string) {
    return this.quotations.sendQuotation(id);
  }

  @RequirePermission('sales.quotations:edit')
  @Post('sales/quotations/:id/confirm')
  confirmQuotation(@Param('id') id: string) {
    return this.quotations.confirmQuotation(id);
  }

  @RequirePermission('sales.quotations:edit')
  @Post('sales/quotations/:id/expire')
  expireQuotation(@Param('id') id: string) {
    return this.quotations.expireQuotation(id);
  }

  @RequirePermission('sales.quotations:edit')
  @Post('sales/quotations/:id/convert')
  async convertQuotation(@Param('id') id: string) {
    const order = await this.quotations.convertQuotation(id);
    await this.syncCustomerLevel(order.customerId);
    return order;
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

  @RequirePermission('sales.rma:edit')
  @Post('rmas/:id/approve')
  approveRma(@Param('id') id: string) {
    return this.rma.approveRma(id);
  }

  @RequirePermission('sales.rma:edit')
  @Post('rmas/:id/reject')
  rejectRma(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RejectRmaRequestSchema)) body: RejectRmaRequest,
  ) {
    return this.rma.rejectRma(id, body.reason);
  }

  @RequirePermission('sales.rma:edit')
  @Post('rmas/:id/receive')
  receiveRma(@Param('id') id: string) {
    return this.rma.receiveRma(id);
  }

  @RequirePermission('sales.rma:edit')
  @Post('rmas/:id/refund')
  refundRma(@Param('id') id: string) {
    return this.rma.refundRma(id);
  }

  @RequirePermission('sales.rma:edit')
  @Post('rmas/:id/cancel')
  cancelRma(@Param('id') id: string) {
    return this.rma.cancelRma(id);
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

  @RequirePermission('sales.exchanges:edit')
  @Post('sales/exchanges/:id/approve')
  approveExchange(@Param('id') id: string) {
    return this.exchange.approveExchange(id);
  }

  @RequirePermission('sales.exchanges:edit')
  @Post('sales/exchanges/:id/reject')
  rejectExchange(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RejectExchangeRequestSchema)) body: RejectExchangeRequest,
  ) {
    return this.exchange.rejectExchange(id, body.reason);
  }

  @RequirePermission('sales.exchanges:edit')
  @Post('sales/exchanges/:id/receive')
  receiveExchange(@Param('id') id: string) {
    return this.exchange.receiveExchange(id);
  }

  @RequirePermission('sales.exchanges:edit')
  @Post('sales/exchanges/:id/exchange')
  completeExchange(@Param('id') id: string) {
    return this.exchange.completeExchange(id);
  }

  @RequirePermission('sales.exchanges:edit')
  @Post('sales/exchanges/:id/cancel')
  cancelExchange(@Param('id') id: string) {
    return this.exchange.cancelExchange(id);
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

  @RequirePermission('sales.shipments:edit')
  @Post('shipments/:id/pick')
  pickShipment(@Param('id') id: string) {
    return this.shipment.pickShipment(id);
  }

  @RequirePermission('sales.shipments:edit')
  @Post('shipments/:id/pack')
  packShipment(@Param('id') id: string) {
    return this.shipment.packShipment(id);
  }

  @RequirePermission('sales.shipments:edit')
  @Post('shipments/:id/ship')
  shipShipment(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ShipShipmentRequestSchema)) body: ShipShipmentRequest,
  ) {
    return this.shipment.shipShipment(id, body);
  }

  @RequirePermission('sales.shipments:edit')
  @Post('shipments/:id/deliver')
  deliverShipment(@Param('id') id: string) {
    return this.shipment.deliverShipment(id);
  }

  @RequirePermission('sales.shipments:edit')
  @Post('shipments/:id/cancel')
  cancelShipment(@Param('id') id: string) {
    return this.shipment.cancelShipment(id);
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

  @RequirePermission('finance.invoices:edit')
  @Post('invoices/:id/issue')
  issueInvoice(@Param('id') id: string) {
    return this.invoice.issueInvoice(id);
  }

  @RequirePermission('finance.invoices:edit')
  @Post('invoices/:id/void')
  voidInvoice(@Param('id') id: string) {
    return this.invoice.voidInvoice(id);
  }

  @RequirePermission('finance.invoices:edit')
  @Post('invoices/:id/cancel')
  cancelInvoice(@Param('id') id: string) {
    return this.invoice.cancelInvoice(id);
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

  @RequirePermission('stock.transfer:edit')
  @Post('transfers/:id/submit')
  submitTransfer(@Param('id') id: string) {
    return this.transfer.submitTransfer(id);
  }

  @RequirePermission('stock.transfer:edit')
  @Post('transfers/:id/approve')
  approveTransfer(@Param('id') id: string) {
    return this.transfer.approveTransfer(id);
  }

  @RequirePermission('stock.transfer:edit')
  @Post('transfers/:id/reject')
  rejectTransfer(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RejectTransferRequestSchema)) body: RejectTransferRequest,
  ) {
    return this.transfer.rejectTransfer(id, body.reason);
  }

  @RequirePermission('stock.transfer:edit')
  @Post('transfers/:id/complete')
  completeTransfer(@Param('id') id: string) {
    return this.transfer.completeTransfer(id);
  }

  @RequirePermission('stock.transfer:edit')
  @Post('transfers/:id/cancel')
  cancelTransfer(@Param('id') id: string) {
    return this.transfer.cancelTransfer(id);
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

  @RequirePermission('stock.transfer:edit')
  @Post('stocktakes/:id/confirm')
  confirmStocktake(@Param('id') id: string) {
    return this.stocktake.confirmStocktake(id);
  }

  @RequirePermission('stock.transfer:edit')
  @Post('stocktakes/:id/cancel')
  cancelStocktake(@Param('id') id: string) {
    return this.stocktake.cancelStocktake(id);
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
