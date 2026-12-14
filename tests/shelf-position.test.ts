import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { UpdateLotRequestSchema } from "@erp/contracts"
import { InventoryService } from "../src/application/inventory.service"
import { PurchaseService } from "../src/application/purchase.service"
import { TENANT_ID } from "../src/domain/tenant"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"

/**
 * 仓库 3D 第一期后端：批次货位（排/列/层）。
 * PATCH 批次可设可清、非法货位契约层拦截、入库带货位落批、
 * 合并既有批次时货位为空才补、非空不覆盖（与效期同口径）。
 * 存量批次 shelfPosition 为 null（未编货位），后端不造假数据。
 */
const LOT1 = "00000000-0000-4000-8000-000000000201" // BATCH-001 主仓 SKU-001 ×100
const MISSING = "00000000-0000-4000-8000-000000000999"

function makeEnv() {
  const db = new InMemoryDatabase()
  return { db, inventory: new InventoryService(db), purchase: new PurchaseService(db) }
}

async function makeSupplier(db: InMemoryDatabase) {
  const supplier = {
    id: randomUUID(),
    tenantId: TENANT_ID,
    code: `SUP-${randomUUID().slice(0, 8)}`,
    name: "货位测试供应商",
    rating: 4 as const,
    enabled: true,
  }
  await db.saveSupplier(supplier)
  return supplier
}

async function approvedOrder(db: InMemoryDatabase, purchase: PurchaseService, skuId: string, quantity: number) {
  const supplier = await makeSupplier(db)
  const order = await purchase.createPurchaseOrder({ supplierId: supplier.id, lines: [{ skuId, quantity }] })
  await purchase.submitPurchaseOrder(order.id)
  await purchase.approvePurchaseOrder(order.id)
  return order
}

describe("批次货位 shelfPosition", () => {
  it("存量种子批次货位为 null（未编货位）", async () => {
    const { db } = makeEnv()
    const lot = await db.findLot(LOT1)
    expect(lot?.shelfPosition).toBeNull()
  })

  it("PATCH 设置货位后可读回，只改货位不动效期", async () => {
    const { inventory } = makeEnv()
    const set = await inventory.updateLot(LOT1, { shelfPosition: { aisle: 2, bay: 5, level: 3 } })
    expect(set.shelfPosition).toEqual({ aisle: 2, bay: 5, level: 3 })
    expect(set.expiryDate).toBeNull()
  })

  it("PATCH 传 null 清除货位", async () => {
    const { inventory } = makeEnv()
    await inventory.updateLot(LOT1, { shelfPosition: { aisle: 1, bay: 1, level: 1 } })
    const cleared = await inventory.updateLot(LOT1, { shelfPosition: null })
    expect(cleared.shelfPosition).toBeNull()
  })

  it("批次不存在 404", async () => {
    const { inventory } = makeEnv()
    await expect(
      inventory.updateLot(MISSING, { shelfPosition: { aisle: 1, bay: 1, level: 1 } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("非法货位契约层拦截：0、负数、小数、缺字段、空 body", () => {
    expect(UpdateLotRequestSchema.safeParse({ shelfPosition: { aisle: 0, bay: 1, level: 1 } }).success).toBe(false)
    expect(UpdateLotRequestSchema.safeParse({ shelfPosition: { aisle: 1, bay: -2, level: 1 } }).success).toBe(false)
    expect(UpdateLotRequestSchema.safeParse({ shelfPosition: { aisle: 1.5, bay: 1, level: 1 } }).success).toBe(false)
    expect(UpdateLotRequestSchema.safeParse({ shelfPosition: { aisle: 1, bay: 1 } }).success).toBe(false)
    expect(UpdateLotRequestSchema.safeParse({}).success).toBe(false)
    expect(UpdateLotRequestSchema.safeParse({ shelfPosition: null }).success).toBe(true)
    expect(UpdateLotRequestSchema.safeParse({ expiryDate: null }).success).toBe(true)
  })

  it("入库带货位：无既有批次时新建批次落货位", async () => {
    const { db, purchase } = makeEnv()
    const skuId = randomUUID()
    await db.saveSku({
      id: skuId, spuId: randomUUID(), code: "SHELF-NEW", spec: "标准版", unit: "件", enabled: true, cost: null,
    })
    await db.savePrice({
      id: randomUUID(), skuId, channelCode: "DIRECT",
      price: { amount: 10000, currency: "CNY" }, effectiveFrom: new Date().toISOString(),
    })
    const order = await approvedOrder(db, purchase, skuId, 4)
    await purchase.receivePurchaseOrder(order.id, {
      lines: [{ skuId, quantity: 4, shelfPosition: { aisle: 3, bay: 7, level: 2 } }],
    })
    const lot = await db.findLotBySku(skuId)
    expect(lot?.shelfPosition).toEqual({ aisle: 3, bay: 7, level: 2 })
    expect(lot?.totalQty).toBe(4)
  })

  it("入库合并既有批次：货位为空才补、非空不覆盖", async () => {
    const { db, purchase, inventory } = makeEnv()
    const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[0]
    if (!sku) throw new Error("演示数据缺少 SKU")

    // 既有种子批次货位为空：入库带货位补上
    const first = await approvedOrder(db, purchase, sku.id, 2)
    await purchase.receivePurchaseOrder(first.id, {
      lines: [{ skuId: sku.id, quantity: 2, shelfPosition: { aisle: 1, bay: 2, level: 1 } }],
    })
    expect((await db.findLot(LOT1))?.shelfPosition).toEqual({ aisle: 1, bay: 2, level: 1 })

    // 既有货位非空：再次入库带别的货位不覆盖（改货位走 PATCH）
    const second = await approvedOrder(db, purchase, sku.id, 2)
    await purchase.receivePurchaseOrder(second.id, {
      lines: [{ skuId: sku.id, quantity: 2, shelfPosition: { aisle: 9, bay: 9, level: 9 } }],
    })
    expect((await db.findLot(LOT1))?.shelfPosition).toEqual({ aisle: 1, bay: 2, level: 1 })

    // PATCH 可改到新货位
    const moved = await inventory.updateLot(LOT1, { shelfPosition: { aisle: 9, bay: 9, level: 9 } })
    expect(moved.shelfPosition).toEqual({ aisle: 9, bay: 9, level: 9 })
  })
})
