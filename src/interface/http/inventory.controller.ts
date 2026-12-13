import { Body, Controller, Get, Param, Patch, Post, Query, UseInterceptors } from '@nestjs/common';
import { DomainError } from '../../domain/ports';
import { RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  type CreateStocktakeRequest,
  CreateStocktakeRequestSchema,
  type CreateTransferRequest,
  CreateTransferRequestSchema,
  type CreateWarehouseRequest,
  CreateWarehouseRequestSchema,
  type PageQueryParams,
  PageQueryParamsSchema,
  type UpdateLotRequest,
  UpdateLotRequestSchema,
  type UpdateStocktakeRequest,
  UpdateStocktakeRequestSchema,
  type UpdateTransferRequest,
  UpdateTransferRequestSchema,
  type UpdateWarehouseRequest,
  UpdateWarehouseRequestSchema,
} from '@erp/contracts';
import { WarehouseService } from '../../application/warehouse.service';
import { InventoryService } from '../../application/inventory.service';
import { TransferService } from '../../application/transfer.service';
import { StocktakeService } from '../../application/stocktake.service';
import { AuditInterceptor } from './audit.interceptor';

/** 库存：仓库档案 / 批次 / 调拨 / 盘点。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class InventoryController {
  constructor(
    private readonly warehouse: WarehouseService,
    private readonly inventory: InventoryService,
    private readonly transfer: TransferService,
    private readonly stocktake: StocktakeService,
  ) {}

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
    return this.inventory.listLots(query);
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
    return this.inventory.listLotReservations(id, query);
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
}
