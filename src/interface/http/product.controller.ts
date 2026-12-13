import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseInterceptors } from '@nestjs/common';
import { RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  type CreateCategoryRequest,
  CreateCategoryRequestSchema,
  type CreatePriceRequest,
  CreatePriceRequestSchema,
  type CreatePriceTierRequest,
  CreatePriceTierRequestSchema,
  type CreateSkuRequest,
  CreateSkuRequestSchema,
  type CreateSpuRequest,
  CreateSpuRequestSchema,
  type PageQueryParams,
  PageQueryParamsSchema,
  type PriceTierListQuery,
  PriceTierListQuerySchema,
  type ResolvePriceQuery,
  ResolvePriceQuerySchema,
  type UpdateCategoryRequest,
  UpdateCategoryRequestSchema,
  type UpdatePriceRequest,
  UpdatePriceRequestSchema,
  type UpdatePriceTierRequest,
  UpdatePriceTierRequestSchema,
  type UpdateSkuRequest,
  UpdateSkuRequestSchema,
} from '@erp/contracts';
import { ProductService } from '../../application/product.service';
import { CategoryService } from '../../application/category.service';
import { PriceTierService } from '../../application/price-tier.service';
import { AuditInterceptor } from './audit.interceptor';

/** 商品中心：SPU / SKU / 价格档案 / 分类 / 价格档。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class ProductController {
  constructor(
    private readonly product: ProductService,
    private readonly category: CategoryService,
    private readonly priceTier: PriceTierService,
  ) {}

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
    return this.product.listSkus(query);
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
    return this.product.updateSku(id, body);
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
}
