import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  CreateSupplierRequest,
  PageQueryParams,
  Supplier,
  UpdateSupplierRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { TENANT_ID } from '../domain/tenant';

/**
 * 供应商档案：列表 / 新建 / 编辑停用。
 * 此前这三段逻辑内联在 controller 里直读 DatabasePort（四层穿帮点），
 * 2026-12-13 架构整改抽到 application 层，行为与原内联实现逐字一致。
 */
@Injectable()
export class SupplierService {
  constructor(private readonly db: DatabasePort) {}

  listSuppliers(params: PageQueryParams): Promise<Page<Supplier>> {
    return this.db.listSuppliers(params);
  }

  async createSupplier(input: CreateSupplierRequest): Promise<Supplier> {
    const supplier: Supplier = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      code: input.code,
      name: input.name,
      ...(input.contact ? { contact: input.contact } : {}),
      ...(input.phone ? { phone: input.phone } : {}),
      rating: input.rating,
      enabled: true,
    };
    await this.db.saveSupplier(supplier);
    return supplier;
  }

  /** 供应商编辑/停用：saveSupplier 本来就是 upsert，直接合并后保存 */
  async updateSupplier(id: string, input: UpdateSupplierRequest): Promise<Supplier> {
    const found = await this.db.findSupplier(id);
    if (!found) throw new DomainError('NOT_FOUND', `供应商 ${id} 不存在`, 404);
    const merged: Supplier = {
      ...found,
      name: input.name ?? found.name,
      contact: input.contact ?? found.contact,
      phone: input.phone ?? found.phone,
      rating: input.rating ?? found.rating,
      enabled: input.enabled ?? found.enabled,
    };
    await this.db.saveSupplier(merged);
    return merged;
  }
}
