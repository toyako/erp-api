import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  CreateTransferRequest,
  InventoryLot,
  PageQueryParams,
  Transfer,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { compareFefoLotOrder } from '../domain/expiry';
import { assertTransferTransition } from '../domain/transfer-state';
import { findWarehouseByCodeOrName, lotBelongsToWarehouse } from '../domain/warehouse-location';
import { TENANT_ID } from '../domain/tenant';

@Injectable()
export class TransferService {
  constructor(private readonly db: DatabasePort) {}

  listTransfers(params: PageQueryParams) {
    return this.db.listTransfers(params);
  }

  async findTransfer(id: string): Promise<Transfer> {
    const found = await this.db.findTransfer(id);
    if (!found) throw new DomainError('NOT_FOUND', `调拨单 ${id} 不存在`, 404);
    return found;
  }

  /**
   * 建单校验：SKU 存在、源库位与目标库位是不同仓库、两端都须是已启用的仓库；建单时不扣库存。
   * 库位值可能是编码也可能是名称（批次 location 旧数据是名称、新建仓库用编码），
   * 按编码或名称解析到仓库档案后再比对——同仓库的不同写法（如“主仓”与 WH001）也算相同。
   */
  async createTransfer(input: CreateTransferRequest): Promise<Transfer> {
    const from = await findWarehouseByCodeOrName(this.db, input.fromLocation);
    if (!from || !from.enabled) {
      throw new DomainError('NOT_FOUND', `源库位 ${input.fromLocation} 不是已启用的仓库，请先在仓库档案里建好`, 400);
    }
    const to = await findWarehouseByCodeOrName(this.db, input.toLocation);
    if (!to || !to.enabled) {
      throw new DomainError('NOT_FOUND', `目标库位 ${input.toLocation} 不是已启用的仓库，请先在仓库档案里建好`, 400);
    }
    if (from.id === to.id) {
      throw new DomainError('INVALID_STATE', '源库位与目标库位是同一个仓库，不能调拨', 400);
    }
    const sku = await this.db.findSku(input.skuId);
    if (!sku) throw new DomainError('NOT_FOUND', `SKU ${input.skuId} 不存在`, 404);
    const transfer: Transfer = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      transferNo: await nextDocNo('TRF', (p) => this.db.listTransfers(p), (t) => t.transferNo),
      skuId: input.skuId,
      fromLocation: input.fromLocation,
      toLocation: input.toLocation,
      quantity: input.quantity,
      status: 'draft',
      batchCode: null,
      rejectReason: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    await this.db.saveTransfer(transfer);
    return transfer;
  }

  /** 提交审核：draft → submitted */
  async submitTransfer(id: string): Promise<Transfer> {
    const transfer = await this.requireTransfer(id);
    assertTransferTransition(transfer.status, 'submitted');
    transfer.status = 'submitted';
    await this.db.saveTransfer(transfer);
    return transfer;
  }

  /** 审核通过：submitted → approved */
  async approveTransfer(id: string): Promise<Transfer> {
    const transfer = await this.requireTransfer(id);
    assertTransferTransition(transfer.status, 'approved');
    transfer.status = 'approved';
    await this.db.saveTransfer(transfer);
    return transfer;
  }

  /** 拒绝：原因必填（无原因 400），落库到 rejectReason；只允许 submitted → rejected */
  async rejectTransfer(id: string, reason: string): Promise<Transfer> {
    const transfer = await this.requireTransfer(id);
    if (!reason?.trim()) {
      throw new DomainError('INVALID_STATE', '拒绝原因不能为空', 400);
    }
    assertTransferTransition(transfer.status, 'rejected');
    transfer.status = 'rejected';
    transfer.rejectReason = reason.trim();
    await this.db.saveTransfer(transfer);
    return transfer;
  }

  /**
   * 完成调拨：FEFO 取源库位到期最早的批次扣数（无期限最后，其余 batchCode/location/id；
   * 不跳过期批——调拨是移动实物库存，过期批也要能调去隔离仓，与占用分配口径不同），
   * 目标库位同 batchCode 的批次加数，目标无该批次则新建（batchCode 与到期日都继承源批次）；
   * 目标既有批次无期限而源批有效期时补上、既有非空不覆盖；回填 batchCode 并记 completedAt；整单同一事务。
   */
  async completeTransfer(id: string): Promise<Transfer> {
    return this.db.runInTransaction(async (tx) => {
      const transfer = await tx.findTransfer(id);
      if (!transfer) throw new DomainError('NOT_FOUND', `调拨单 ${id} 不存在`, 404);
      assertTransferTransition(transfer.status, 'completed');
      const fromWarehouse = await findWarehouseByCodeOrName(tx, transfer.fromLocation);
      const toWarehouse = await findWarehouseByCodeOrName(tx, transfer.toLocation);
      if (!fromWarehouse || !toWarehouse) {
        throw new DomainError('NOT_FOUND', '调拨单的库位不是已启用的仓库', 400);
      }
      const lots = await this.collectAllLots(tx);
      const source = lots
        .filter((l) => l.skuId === transfer.skuId && lotBelongsToWarehouse(l.location, fromWarehouse))
        .sort(compareFefoLotOrder)[0];
      if (!source) {
        throw new DomainError('CONFLICT', `源库位 ${transfer.fromLocation} 没有该 SKU 的批次`, 409);
      }
      if (source.availableQty < transfer.quantity) {
        throw new DomainError('CONFLICT', `源批次 ${source.batchCode} 可用 ${source.availableQty} 件，不足 ${transfer.quantity} 件`, 409);
      }
      source.availableQty -= transfer.quantity;
      source.totalQty -= transfer.quantity;
      await tx.saveLot(source);
      const dest = lots.find(
        (l) => l.skuId === transfer.skuId && lotBelongsToWarehouse(l.location, toWarehouse) && l.batchCode === source.batchCode,
      );
      if (dest) {
        dest.availableQty += transfer.quantity;
        dest.totalQty += transfer.quantity;
        if (!dest.expiryDate && source.expiryDate) dest.expiryDate = source.expiryDate;
        await tx.saveLot(dest);
      } else {
        await tx.saveLot({
          id: randomUUID(),
          tenantId: TENANT_ID,
          skuId: transfer.skuId,
          batchCode: source.batchCode,
          location: transfer.toLocation,
          availableQty: transfer.quantity,
          reservedQty: 0,
          totalQty: transfer.quantity,
          expiryDate: source.expiryDate ?? null,
          // 调拨到新仓货位不继承源仓位置，未编货位待重新编排
          shelfPosition: null,
        });
      }
      transfer.status = 'completed';
      transfer.batchCode = source.batchCode;
      transfer.completedAt = new Date().toISOString();
      await tx.saveTransfer(transfer);
      return transfer;
    });
  }

  /** 取消：只改状态，不动库存 */
  async cancelTransfer(id: string): Promise<Transfer> {
    const transfer = await this.requireTransfer(id);
    assertTransferTransition(transfer.status, 'cancelled');
    transfer.status = 'cancelled';
    await this.db.saveTransfer(transfer);
    return transfer;
  }

  /** 找批用：分页循环拉全量批次，与 DashboardService 同款做法 */
  private async collectAllLots(db: DatabasePort): Promise<InventoryLot[]> {
    const all: InventoryLot[] = [];
    let page = 1;
    for (;;) {
      const result: Page<InventoryLot> = await db.listLots({ page, pageSize: 200 });
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }

  private async requireTransfer(id: string): Promise<Transfer> {
    const transfer = await this.db.findTransfer(id);
    if (!transfer) throw new DomainError('NOT_FOUND', `调拨单 ${id} 不存在`, 404);
    return transfer;
  }
}
