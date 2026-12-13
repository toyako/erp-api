import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseInterceptors } from '@nestjs/common';
import { DomainError } from '../../domain/ports';
import { RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  type CreateExchangeRequest,
  CreateExchangeRequestSchema,
  type CreateOrderRequest,
  CreateOrderRequestSchema,
  type CreateQuotationRequest,
  CreateQuotationRequestSchema,
  type CreateRmaRequest,
  CreateRmaRequestSchema,
  type CreateShipmentRequest,
  CreateShipmentRequestSchema,
  type PageQueryParams,
  PageQueryParamsSchema,
  type Role,
  type UpdateExchangeRequest,
  UpdateExchangeRequestSchema,
  type UpdateOrderRequest,
  UpdateOrderRequestSchema,
  type UpdateQuotationRequest,
  UpdateQuotationRequestSchema,
  type UpdateRmaRequest,
  UpdateRmaRequestSchema,
  type UpdateShipmentRequest,
  UpdateShipmentRequestSchema,
} from '@erp/contracts';
import { SalesService } from '../../application/sales.service';
import { QuotationService } from '../../application/quotation.service';
import { CustomerService } from '../../application/customer.service';
import { PermissionService } from '../../application/permission.service';
import { RmaService } from '../../application/rma.service';
import { ExchangeService } from '../../application/exchange.service';
import { ShipmentService } from '../../application/shipment.service';
import { actorOf } from './actor';
import { AuditInterceptor } from './audit.interceptor';

/** 销售链：订单 / 报价单 / 退货 / 换货 / 发货。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class SalesController {
  constructor(
    private readonly sales: SalesService,
    private readonly quotations: QuotationService,
    private readonly customer: CustomerService,
    private readonly permissions: PermissionService,
    private readonly rma: RmaService,
    private readonly exchange: ExchangeService,
    private readonly shipment: ShipmentService,
  ) {}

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
    return this.sales.listOrderReservations(id, query);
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
        throw new DomainError('FORBIDDEN', '当前角色没有该操作的权限');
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
   * 销售订单更新（RESTful）：PATCH 共用一个入口——状态流转（确认 / 履约 /
   * 取消）与草稿编辑（customerId / lines）都走 service 的 updateOrder，
   * 先编辑后流转同一事务；paid → confirmed 回退拦截已下沉 service。
   */
  @RequirePermission('sales.orders:edit')
  @Patch('sales/orders/:id')
  async updateOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateOrderRequestSchema)) body: UpdateOrderRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    const order = await this.sales.updateOrder(id, body, actorOf(req));
    if (body.status === 'cancelled' || body.customerId !== undefined) {
      await this.syncCustomerLevel(order.customerId);
    }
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
    // 纯改有效期不补 lines（service 不重定价）；改客户未带 lines 才用现有行补齐。
    const lines =
      body.lines ??
      (body.customerId !== undefined
        ? (await this.quotations.findQuotation(id)).lines.map((l) => ({
            skuId: l.skuId,
            quantity: l.quantity,
          }))
        : undefined);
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
}
