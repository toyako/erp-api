import type { Warehouse } from '@erp/contracts';
import type { DatabasePort } from './ports';

/**
 * 库位值可能是仓库编码也可能是仓库名称：批次 location 存的是入库时写的值，
 * 旧数据是名称（DEFAULT_LOCATION='主仓'），新建仓库用编码（WH001/WH002）。
 * 两端都按解析到同一仓库档案来比对，不再直接比字符串。
 */
export async function findWarehouseByCodeOrName(db: DatabasePort, location: string): Promise<Warehouse | null> {
  const byCode = await db.findWarehouseByCode(location);
  if (byCode) return byCode;
  const page = await db.listWarehouses({ page: 1, pageSize: 200 });
  return page.items.find((w) => w.name === location) ?? null;
}

/** 批次是否属于该仓库：批次 location 可能是编码也可能是名称 */
export function lotBelongsToWarehouse(lotLocation: string, warehouse: Warehouse): boolean {
  return lotLocation === warehouse.code || lotLocation === warehouse.name;
}

/**
 * 入库默认库位解析成仓库编码：新建批次统一用编码存（旧名称批次靠上面两个函数兼容）。
 * 解析不到则回落原值，保持旧行为。
 */
export async function resolveDefaultLocationCode(db: DatabasePort, fallback: string): Promise<string> {
  const warehouse = await findWarehouseByCodeOrName(db, fallback);
  return warehouse ? warehouse.code : fallback;
}
