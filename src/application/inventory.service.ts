import { Injectable } from '@nestjs/common';
import type { InventoryLot, PageQueryParams, StockReservation, UpdateLotRequest } from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';

/**
 * 批次库存服务：批次列表 / 占用明细 / 到期日与货位补录修正。
 * 入库落效期与货位在 PurchaseService，FEFO 分配在 domain/expiry.ts。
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

  /**
   * 补录/修正到期日与货位：带的字段才改，传 null 清除对应字段；批次不存在 404。
   * 货位非法值（非正整数等）在契约层拦截，不进到这里。
   */
  async updateLot(id: string, input: UpdateLotRequest): Promise<InventoryLot> {
    const lot = await this.db.updateLot(id, input);
    if (!lot) throw new DomainError('NOT_FOUND', `批次 ${id} 不存在`, 404);
    return lot;
  }
}
