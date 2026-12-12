import type { InventoryLot } from '@erp/contracts';
import { addDays, todayInTimezone } from './timezone';

/**
 * 批次效期口径（纯函数）：
 * - expiryDate 为 YYYY-MM-DD 或 null（null = 无期限，存量批次与未填效期的入库批次）；
 * - 临期 = expiryDate ∈ [今天, 今天+30天]，过期 = expiryDate < 今天；
 * - 今天按租户时区 Asia/Shanghai 自然日（domain/timezone.ts，与日汇总同一口径）；
 * - FEFO 分配序 = (expiryDate 升序、null 排最后, batchCode, location, id)；
 *   无到期日时与旧批次序 (batchCode, location, id) 完全一致；
 * - 过期批次不可新占用（分配时跳过）；已占用后过期的占用记录不动、
 *   履约照常扣减，靠待办效期提醒暴露，不自动释放。
 */

/** 临期窗口天数：到期日在 [今天, 今天+EXPIRY_WARNING_DAYS] 内算临期 */
export const EXPIRY_WARNING_DAYS = 30;

export type ExpiryStatus = 'expired' | 'expiring' | 'normal' | 'no-expiry';

/** 单个到期日的效期状态；today 缺省为租户时区今天（测试可注入固定日期） */
export function expiryStatus(
  expiryDate: string | null | undefined,
  today: string = todayInTimezone(),
): ExpiryStatus {
  if (!expiryDate) return 'no-expiry';
  if (expiryDate < today) return 'expired';
  if (expiryDate <= addDays(today, EXPIRY_WARNING_DAYS)) return 'expiring';
  return 'normal';
}

export function isExpiredLot(
  lot: Pick<InventoryLot, 'expiryDate'>,
  today: string = todayInTimezone(),
): boolean {
  return expiryStatus(lot.expiryDate, today) === 'expired';
}

/**
 * 批次固定序 (batchCode, location, id)：批次列表与 findLotBySku 的排序，
 * 码位顺序与 Postgres C 排序一致，不用 localeCompare（双适配器同口径）。
 */
export function compareLotOrder(
  a: Pick<InventoryLot, 'batchCode' | 'location' | 'id'>,
  b: Pick<InventoryLot, 'batchCode' | 'location' | 'id'>,
): number {
  return a.batchCode < b.batchCode ? -1 : a.batchCode > b.batchCode ? 1
    : a.location < b.location ? -1 : a.location > b.location ? 1
      : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** FEFO 序：到期日早的先出、无期限（null）排最后，其余按批次固定序 */
export function compareFefoLotOrder(
  a: Pick<InventoryLot, 'expiryDate' | 'batchCode' | 'location' | 'id'>,
  b: Pick<InventoryLot, 'expiryDate' | 'batchCode' | 'location' | 'id'>,
): number {
  const ea = a.expiryDate ?? null;
  const eb = b.expiryDate ?? null;
  if (ea !== eb) {
    if (ea === null) return 1;
    if (eb === null) return -1;
    return ea < eb ? -1 : 1;
  }
  return compareLotOrder(a, b);
}

/**
 * 可占用批次：跳过过期批次、按 FEFO 序排列（不改入参数组顺序）。
 * 销售建单占用、换货换入扣减共用；调拨只借 FEFO 序选源批、不跳过期
 * （移动实物库存，过期批也要能调去隔离仓），见 TransferService。
 */
export function allocatableLots<T extends InventoryLot>(
  lots: readonly T[],
  today: string = todayInTimezone(),
): T[] {
  return lots.filter((lot) => !isExpiredLot(lot, today)).sort(compareFefoLotOrder);
}

/** 效期库存概览（当前快照）：qty 为 totalQty 合计；无期限只数批次数 */
export function expiryOverviewOf(
  lots: readonly InventoryLot[],
  today: string = todayInTimezone(),
): {
  expiringLots: number;
  expiringQty: number;
  expiredLots: number;
  expiredQty: number;
  noExpiryLots: number;
} {
  const overview = { expiringLots: 0, expiringQty: 0, expiredLots: 0, expiredQty: 0, noExpiryLots: 0 };
  for (const lot of lots) {
    const status = expiryStatus(lot.expiryDate, today);
    if (status === 'expiring') {
      overview.expiringLots += 1;
      overview.expiringQty += lot.totalQty;
    } else if (status === 'expired') {
      overview.expiredLots += 1;
      overview.expiredQty += lot.totalQty;
    } else if (status === 'no-expiry') {
      overview.noExpiryLots += 1;
    }
  }
  return overview;
}
