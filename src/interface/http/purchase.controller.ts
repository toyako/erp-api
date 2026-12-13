import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseInterceptors } from '@nestjs/common';
import { DomainError } from '../../domain/ports';
import { RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  type CreatePurchaseOrderRequest,
  CreatePurchaseOrderRequestSchema,
  type CreateSupplierRequest,
  CreateSupplierRequestSchema,
  type GoodsReceiptListQuery,
  GoodsReceiptListQuerySchema,
  type PageQueryParams,
  PageQueryParamsSchema,
  type ReceivePurchaseOrderRequest,
  ReceivePurchaseOrderRequestSchema,
  type UpdateGoodsReceiptRequest,
  UpdateGoodsReceiptRequestSchema,
  type UpdatePurchaseOrderRequest,
  UpdatePurchaseOrderRequestSchema,
  type UpdateSupplierRequest,
  UpdateSupplierRequestSchema,
} from '@erp/contracts';
import { SupplierService } from '../../application/supplier.service';
import { PurchaseService } from '../../application/purchase.service';
import { actorOf } from './actor';
import { AuditInterceptor } from './audit.interceptor';

/** 采购链：供应商 / 采购订单 / 入库单。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class PurchaseController {
  constructor(
    private readonly supplier: SupplierService,
    private readonly purchase: PurchaseService,
  ) {}

  @RequirePermission('purchase.suppliers:view')
  @Get('purchase/suppliers')
  async suppliers(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.supplier.listSuppliers(query);
  }

  @RequirePermission('purchase.suppliers:edit')
  @Post('purchase/suppliers')
  async createSupplier(
    @Body(new ZodValidationPipe(CreateSupplierRequestSchema)) body: CreateSupplierRequest,
  ) {
    return this.supplier.createSupplier(body);
  }

  /** 供应商编辑/停用：saveSupplier 本来就是 upsert，直接合并后保存 */
  @RequirePermission('purchase.suppliers:edit')
  @Patch('purchase/suppliers/:id')
  async updateSupplier(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateSupplierRequestSchema)) body: UpdateSupplierRequest,
  ) {
    return this.supplier.updateSupplier(id, body);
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
   * 草稿编辑：带 supplierId / lines（不带 status）走草稿编辑——draft 直接改，
   * rejected 带编辑字段回草稿并应用编辑；status='draft' 为驳回回草稿
   * （contracts 的 status 枚举补上 draft 后即通，现行入口是 rejected 带编辑字段）。
   */
  @RequirePermission('purchase.orders:edit')
  @Patch('purchase/orders/:id')
  updatePurchaseOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdatePurchaseOrderRequestSchema)) body: UpdatePurchaseOrderRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    const status = body.status as string | undefined;
    if (body.supplierId !== undefined || body.lines !== undefined) {
      if (status !== undefined && status !== 'draft') {
        throw new DomainError(
          'INVALID_STATE',
          '状态流转不能同时带编辑字段，请分开操作：先保存草稿编辑，再提交 / 审核 / 取消',
          409,
        );
      }
      return this.purchase.updatePurchaseOrderDraft(id, body);
    }
    switch (status) {
      case 'draft':
        return this.purchase.returnPurchaseOrderToDraft(id);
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

  /**
   * 入库单作废：PATCH { status: 'voided' }，权限同入库创建（purchase.receipts:edit）。
   * 可否作废（库存占用 / 付款核销）由 service 校验并给中文引导。
   */
  @RequirePermission('purchase.receipts:edit')
  @Patch('purchase/receipts/:id')
  voidGoodsReceipt(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateGoodsReceiptRequestSchema)) body: UpdateGoodsReceiptRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    void body;
    return this.purchase.voidGoodsReceipt(id, req?.user?.username ?? 'system');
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
}
