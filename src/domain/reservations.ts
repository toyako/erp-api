import type { StockReservation } from '@erp/contracts';
import type { DatabasePort, StockReservationListQuery } from './ports';

/**
 * 占用明细共用逻辑（销售取消 / 履约扣减 / 盘点释放 / 拣货回填共用）：
 * 新单（有任意状态占用记录）一律按记录逐批动原批；
 * 存量旧单（迁移前建单、无任何记录）由调用方走旧聚合逻辑（findLotBySku + min 推算）。
 * 判定口径只看「是否存在任意状态记录」——记录已被盘点全释放的单也不回落旧逻辑，
 * 避免重复释放/重复扣减。
 */

/** 分页拉全量占用记录（createdAt 升序、id 次序，仓储层已保证确定排序） */
export async function listAllReservations(
  tx: DatabasePort,
  query?: StockReservationListQuery,
): Promise<StockReservation[]> {
  const out: StockReservation[] = [];
  let page = 1;
  for (;;) {
    const res = await tx.listReservations({ page, pageSize: 200 }, query);
    out.push(...res.items);
    if (out.length >= res.total || res.items.length === 0) break;
    page += 1;
  }
  return out;
}

/**
 * 取消释放（按记录）：active 记录逐条释放回原批（reserved 减、available 加回），
 * 记录结清为 released。返回 false 表示该订单无任何记录（存量旧单），调用方走旧逻辑。
 * 盘点已释放掉的部分不在 active 里，只释放记录剩余，不推算补齐。
 */
export async function releaseReservationsForOrder(tx: DatabasePort, orderId: string): Promise<boolean> {
  const reservations = await listAllReservations(tx, { orderId });
  if (reservations.length === 0) return false;
  const now = new Date().toISOString();
  for (const reservation of reservations) {
    if (reservation.status !== 'active' || reservation.remainingQty <= 0) continue;
    const lot = await tx.findLot(reservation.lotId);
    if (lot) {
      // 不变量下 lot.reservedQty >= remainingQty；min 兜底防脏数据把占用减成负数
      const released = Math.min(reservation.remainingQty, lot.reservedQty);
      lot.reservedQty -= released;
      lot.availableQty += released;
      await tx.saveLot(lot);
    }
    reservation.remainingQty = 0;
    reservation.status = 'released';
    reservation.closedAt = now;
    reservation.updatedAt = now;
    await tx.saveReservation(reservation);
  }
  return true;
}

/**
 * 履约扣减（按记录）：active 记录逐条扣原批（reserved 与 total 同减，available 不变），
 * 记录结清为 consumed。返回 false 表示存量旧单，调用方走旧逻辑。
 * 记录合计小于行数量（盘点释放过）只扣记录部分，短缺在履约暴露，不推算补齐。
 */
export async function consumeReservationsForOrder(tx: DatabasePort, orderId: string): Promise<boolean> {
  const reservations = await listAllReservations(tx, { orderId });
  if (reservations.length === 0) return false;
  const now = new Date().toISOString();
  for (const reservation of reservations) {
    if (reservation.status !== 'active' || reservation.remainingQty <= 0) continue;
    const lot = await tx.findLot(reservation.lotId);
    if (lot) {
      const consumed = Math.min(reservation.remainingQty, lot.reservedQty);
      lot.reservedQty -= consumed;
      lot.totalQty -= consumed;
      await tx.saveLot(lot);
    }
    reservation.remainingQty = 0;
    reservation.status = 'consumed';
    reservation.closedAt = now;
    reservation.updatedAt = now;
    await tx.saveReservation(reservation);
  }
  return true;
}
