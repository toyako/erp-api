import { Injectable } from '@nestjs/common';
import type { InventoryLot, PageQueryParams, StockReservation, UpdateLotRequest } from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';

/**
 * 批次库存服务：批次列表 / 占用明细 / 到期日补录修正。
 * 入库落效期在 PurchaseService，FEFO 分配在 domain/expiry.ts。
 */
@Injectable()
export class InventoryService {
  constructor(private readonly db: DatabasePort) {}

  listLots(params: PageQueryParams): Promise<Page<InventoryLot>> {
    return this.db.listLots(params);
  }

  /** 批次占用明细：该批被哪些订单占了多少（createdAt 升序）；批次不存在 404 */
  async listLotReservations(id: string, params: PageQueryParams): Promise<Page<StockReservation>> {
    const lot = await this.db.findLot(id);
    if (!lot) throw new DomainError('NOT_FOUND', `批次 ${id} 不存在`, 404);
    return this.db.listReservations(params, { lotId: id });
  }

  /** 补录/修正到期日：传日期串设为该日，传 null 清除为无期限；批次不存在 404 */
  async updateLot(id: string, input: UpdateLotRequest): Promise<InventoryLot> {
    const lot = await this.db.updateLotExpiry(id, input.expiryDate);
    if (!lot) throw new DomainError('NOT_FOUND', `批次 ${id} 不存在`, 404);
    return lot;
  }
}
