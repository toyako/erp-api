import { Controller, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { DomainError } from '../../domain/ports';
import { RequirePermission } from './auth.guard';
import { ImportService } from '../../application/import.service';
import { AuditInterceptor } from './audit.interceptor';

/** CSV 导入：客户 / 盘点 / 商品 / 供应商。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class ImportController {
  constructor(
    private readonly importer: ImportService,
  ) {}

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
}
