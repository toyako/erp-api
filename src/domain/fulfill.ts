import type { SalesOrder } from '@erp/contracts';
import type { DatabasePort } from './ports';
import { consumeReservationsForOrder } from './reservations';

/**
 * 履约扣数（SalesService.fulfillOrder 与 ShipmentService.shipShipment 共用）：
 * 新单按占用明细逐条扣原批（reserved 与 total 同减，可用量不变），记录结清为 consumed；
 * 存量旧单（无占用记录）走旧聚合逻辑：每行从该 SKU 第一批扣 min(数量, 占用量)。
 * 调用方负责在同一事务内改订单状态；只扣数，不改状态。
 */
export async function deductReservedForOrder(tx: DatabasePort, order: SalesOrder): Promise<void> {
  if (await consumeReservationsForOrder(tx, order.id)) return;
  for (const line of order.lines) {
    const lot = await tx.findLotBySku(line.skuId);
    if (!lot) continue;
    const consumed = Math.min(line.quantity, lot.reservedQty);
    lot.reservedQty -= consumed;
    lot.totalQty -= consumed;
    await tx.saveLot(lot);
  }
}
