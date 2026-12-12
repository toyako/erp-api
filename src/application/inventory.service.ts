import { Injectable } from '@nestjs/common';
import type { InventoryLot, UpdateLotRequest } from '@erp/contracts';
import { DatabasePort, DomainError } from '../domain/ports';

/**
 * 批次库存服务：目前只有批次到期日补录/修正（PATCH /inventory/lots/:id）。
 * 批次列表与占用明细仍由 controller 直读 DatabasePort（既有口径不动）；
 * 入库落效期在 PurchaseService，FEFO 分配在 domain/expiry.ts。
 */
@Injectable()
export class InventoryService {
  constructor(private readonly db: DatabasePort) {}

  /** 补录/修正到期日：传日期串设为该日，传 null 清除为无期限；批次不存在 404 */
  async updateLot(id: string, input: UpdateLotRequest): Promise<InventoryLot> {
    const lot = await this.db.updateLotExpiry(id, input.expiryDate);
    if (!lot) throw new DomainError('NOT_FOUND', `批次 ${id} 不存在`, 404);
    return lot;
  }
}
