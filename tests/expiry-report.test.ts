import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { CustomerService } from "../src/application/customer.service"
import { DashboardService } from "../src/application/dashboard.service"
import { ExchangeService } from "../src/application/exchange.service"
import { InventoryService } from "../src/application/inventory.service"
import { PurchaseService } from "../src/application/purchase.service"
import { RmaService } from "../src/application/rma.service"
import { SalesService } from "../src/application/sales.service"
import { TENANT_ID } from "../src/domain/tenant"
import { TransferService } from "../src/application/transfer.service"
import {
  allocatableLots,
  compareFefoLotOrder,
  expiryOverviewOf,
  expiryStatus,
} from "../src/domain/expiry"
import { addDays, dayStartMsInTimezone, todayInTimezone } from "../src/domain/timezone"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"
import { PERMISSION_KEY } from "../src/interface/http/auth.guard"
import { InventoryController } from "../src/interface/http/inventory.controller"

/**
 * 效期管理与经营报表补齐：FEFO 分配（临期先占、无期限最后、过期跳过）、
 * 入库效期落批与合并不覆盖、PATCH 批次效期、待办效期提醒、
 * customerRanking / expiryOverview 聚合、12m 按月桶（销售+采购）。
 * 日期一律相对租户时区今天计算，不写死固定日期。
 */
const SKU1 = "00000000-0000-4000-8000-000000000101"
const SKU2 = "00000000-0000-4000-8000-000000000102"
const LOT1 = "00000000-0000-4000-8000-000000000201" // BATCH-001 主仓 SKU-001 ×100
const LOT2 = "00000000-0000-4000-8000-000000000202" // BATCH-002 华东仓 SKU-002 ×50
const MISSING = "00000000-0000-4000-8000-000000000999"

function makeEnv() {
  const db = new InMemoryDatabase()
  return {
    db,
    sales: new SalesService(db),
    purchase: new PurchaseService(db),
    dashboard: new DashboardService(db),
    inventory: new InventoryService(db),
    transfer: new TransferService(db),
    exchange: new ExchangeService(db),
    rma: new RmaService(db),
    customer: new CustomerService(db),
  }
}

async function setLot(
  db: InMemoryDatabase,
  id: string,
  patch: { availableQty?: number; reservedQty?: number; expiryDate?: string | null },
) {
  const lot = await db.findLot(id)
  if (!lot) throw new Error(`批次 ${id} 不存在`)
  if (patch.availableQty !== undefined) lot.availableQty = patch.availableQty
  if (patch.reservedQty !== undefined) lot.reservedQty = patch.reservedQty
  if (patch.expiryDate !== undefined) lot.expiryDate = patch.expiryDate
  lot.totalQty = lot.availableQty + lot.reservedQty
  await db.saveLot(lot)
  return lot
}

async function addLot(
  db: InMemoryDatabase,
  input: {
    skuId: string
    batchCode: string
    location?: string
    availableQty: number
    reservedQty?: number
    expiryDate: string | null
  },
) {
  const lot = {
    id: randomUUID(),
    tenantId: TENANT_ID,
    skuId: input.skuId,
    batchCode: input.batchCode,
    location: input.location ?? "主仓",
    availableQty: input.availableQty,
    reservedQty: input.reservedQty ?? 0,
    totalQty: input.availableQty + (input.reservedQty ?? 0),
    expiryDate: input.expiryDate,
  }
  await db.saveLot(lot)
  return lot
}

/** 某自然日（租户时区）正午的 ISO 时刻，落桶/区间判定不受时区边缘影响 */
function noonIso(date: string): string {
  return new Date(dayStartMsInTimezone(date) + 12 * 3600000).toISOString()
}

function addMonths(yearMonth: string, months: number): string {
  const total = Number(yearMonth.slice(0, 4)) * 12 + (Number(yearMonth.slice(5, 7)) - 1) + months
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`
}

describe("效期判定与 FEFO 序（domain/expiry）", () => {
  it("临期边界：昨天过期、今天与今天+30 临期、今天+31 正常、null 无期限", () => {
    const today = todayInTimezone()
    expect(expiryStatus(addDays(today, -1), today)).toBe("expired")
    expect(expiryStatus(today, today)).toBe("expiring")
    expect(expiryStatus(addDays(today, 30), today)).toBe("expiring")
    expect(expiryStatus(addDays(today, 31), today)).toBe("normal")
    expect(expiryStatus(null, today)).toBe("no-expiry")
  })

  it("expiryOverviewOf：临期/过期批数与 totalQty 合计、无期限批数", () => {
    const today = todayInTimezone()
    const lot = (expiryDate: string | null, totalQty: number) => ({
      id: randomUUID(),
      tenantId: TENANT_ID,
      skuId: SKU1,
      batchCode: "B",
      location: "主仓",
      availableQty: totalQty,
      reservedQty: 0,
      totalQty,
      expiryDate,
    })
    expect(
      expiryOverviewOf(
        [
          lot(addDays(today, 5), 10),
          lot(today, 3),
          lot(addDays(today, -2), 7),
          lot(null, 100),
          lot(addDays(today, 90), 50),
        ],
        today,
      ),
    ).toEqual({ expiringLots: 2, expiringQty: 13, expiredLots: 1, expiredQty: 7, noExpiryLots: 1 })
  })

  it("FEFO 比较器：到期升序、null 最后、同到期按 batchCode/location/id；无到期时与旧批次序一致", () => {
    const today = todayInTimezone()
    const base = { tenantId: TENANT_ID, skuId: SKU1, availableQty: 1, reservedQty: 0, totalQty: 1 }
    const lots = [
      { ...base, id: "00000000-0000-4000-8000-0000000000a1", batchCode: "BATCH-A", location: "主仓", expiryDate: null },
      { ...base, id: "00000000-0000-4000-8000-0000000000a2", batchCode: "BATCH-Z", location: "主仓", expiryDate: addDays(today, 10) },
      { ...base, id: "00000000-0000-4000-8000-0000000000a3", batchCode: "BATCH-B", location: "华东仓", expiryDate: addDays(today, 10) },
      { ...base, id: "00000000-0000-4000-8000-0000000000a4", batchCode: "BATCH-B", location: "主仓", expiryDate: addDays(today, 10) },
      { ...base, id: "00000000-0000-4000-8000-0000000000a5", batchCode: "BATCH-C", location: "主仓", expiryDate: addDays(today, -1) },
    ]
    // allocatableLots 跳过期批；同到期 BATCH-B 两批按 location 码位（主 < 华），null 的 BATCH-A 最后
    expect(allocatableLots(lots, today).map((l) => `${l.batchCode}/${l.location}`)).toEqual([
      "BATCH-B/主仓",
      "BATCH-B/华东仓",
      "BATCH-Z/主仓",
      "BATCH-A/主仓",
    ])
    const noExpiry = lots.map((l) => ({ ...l, expiryDate: null }))
    expect([...noExpiry].sort(compareFefoLotOrder).map((l) => l.batchCode)).toEqual([
      "BATCH-A",
      "BATCH-B",
      "BATCH-B",
      "BATCH-C",
      "BATCH-Z",
    ])
  })
})

describe("FEFO 占用分配", () => {
  it("建单占用：临期批先占、无期限最后，占用明细顺序即 FEFO 序", async () => {
    const { db, sales } = makeEnv()
    const today = todayInTimezone()
    await setLot(db, LOT1, { availableQty: 5, expiryDate: addDays(today, 60) })
    const soon = await addLot(db, { skuId: SKU1, batchCode: "BATCH-000", availableQty: 5, expiryDate: addDays(today, 10) })
    const noExpiry = await addLot(db, { skuId: SKU1, batchCode: "BATCH-999", availableQty: 5, expiryDate: null })

    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 7 }] })
    const reservations = (await db.listReservations({ page: 1, pageSize: 20 }, { orderId: order.id })).items
    expect(reservations.map((r) => [r.batchCode, r.quantity])).toEqual([
      ["BATCH-000", 5],
      ["BATCH-001", 2],
    ])
    expect(await db.findLot(soon.id)).toMatchObject({ availableQty: 0, reservedQty: 5 })
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 3, reservedQty: 2 })
    expect(await db.findLot(noExpiry.id)).toMatchObject({ availableQty: 5, reservedQty: 0 })
  })

  it("过期批次跳过：只占非过期批；非过期不足报原库存不足错", async () => {
    const { db, sales } = makeEnv()
    const today = todayInTimezone()
    await setLot(db, LOT1, { availableQty: 100, expiryDate: addDays(today, -1) })
    const fresh = await addLot(db, { skuId: SKU1, batchCode: "BATCH-100", availableQty: 3, expiryDate: null })

    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 3 }] })
    const reservations = (await db.listReservations({ page: 1, pageSize: 20 }, { orderId: order.id })).items
    expect(reservations.map((r) => r.batchCode)).toEqual(["BATCH-100"])
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 100, reservedQty: 0 })
    expect(await db.findLot(fresh.id)).toMatchObject({ availableQty: 0, reservedQty: 3 })

    await expect(sales.createOrder({ lines: [{ skuId: SKU1, quantity: 1 }] })).rejects.toMatchObject({
      code: "INSUFFICIENT_STOCK",
      status: 409,
    })
  })

  it("全部批次过期时建单库存不足、占用不落", async () => {
    const { db, sales } = makeEnv()
    const today = todayInTimezone()
    await setLot(db, LOT1, { availableQty: 100, expiryDate: addDays(today, -10) })
    await expect(sales.createOrder({ lines: [{ skuId: SKU1, quantity: 1 }] })).rejects.toMatchObject({
      code: "INSUFFICIENT_STOCK",
      status: 409,
    })
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 100, reservedQty: 0, totalQty: 100 })
  })

  it("已占用后过期：占用不动、履约照常扣减", async () => {
    const { db, sales, inventory } = makeEnv()
    const today = todayInTimezone()
    await setLot(db, LOT1, { availableQty: 10, expiryDate: addDays(today, 10) })
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 2 }] })
    await sales.confirmOrder(order.id)
    // 收款推 paid 才能履约：直接落 paid 状态（收款核销链路有专门测试覆盖）
    await db.saveOrder({ ...order, status: "paid" })
    // 占用后把到期日改到昨天（模拟占用期间过期）
    await inventory.updateLot(LOT1, { expiryDate: addDays(today, -1) })
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 8, reservedQty: 2, totalQty: 10 })
    const fulfilled = await sales.fulfillOrder(order.id)
    expect(fulfilled.status).toBe("fulfilled")
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 8, reservedQty: 0, totalQty: 8 })
  })

  it("批次列表排序保持 (batchCode, location, id)，不按效期排", async () => {
    const { db } = makeEnv()
    const today = todayInTimezone()
    await setLot(db, LOT1, { expiryDate: addDays(today, 5) })
    await addLot(db, { skuId: SKU1, batchCode: "BATCH-000", availableQty: 1, expiryDate: addDays(today, 90) })
    const lots = (await db.listLots({ page: 1, pageSize: 20 })).items
    expect(lots.map((l) => l.batchCode)).toEqual(["BATCH-000", "BATCH-001", "BATCH-002"])
    expect(lots[1]?.expiryDate).toBe(addDays(today, 5))
    expect(lots[2]?.expiryDate).toBeNull()
  })
})

describe("入库效期", () => {
  async function receivePo(
    env: ReturnType<typeof makeEnv>,
    skuId: string,
    quantity: number,
    expiryDate?: string | null,
  ) {
    const supplier = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      code: `SUP-${randomUUID().slice(0, 8)}`,
      name: "效期供货商",
      rating: 4 as const,
      enabled: true,
    }
    await env.db.saveSupplier(supplier)
    const po = await env.purchase.createPurchaseOrder({
      supplierId: supplier.id,
      lines: [{ skuId, quantity }],
    })
    await env.purchase.submitPurchaseOrder(po.id)
    await env.purchase.approvePurchaseOrder(po.id)
    return env.purchase.receivePurchaseOrder(po.id, {
      lines: [{ skuId, quantity, ...(expiryDate !== undefined ? { expiryDate } : {}) }],
    })
  }

  it("采购入库新建批次落效期；后续入库合并不覆盖既有效期", async () => {
    const env = makeEnv()
    const today = todayInTimezone()
    // 新 SKU 无批次：入库新建批次带效期
    const skuId = randomUUID()
    await env.db.saveSku({
      id: skuId,
      spuId: "00000000-0000-4000-8000-000000000100",
      code: "SKU-EXP",
      spec: "效期版",
      unit: "套",
      enabled: true,
      cost: null,
    })
    await env.db.savePrice({
      id: randomUUID(),
      skuId,
      channelCode: "DIRECT",
      price: { amount: 10000, currency: "CNY" },
      effectiveFrom: new Date().toISOString(),
    })
    const first = addDays(today, 20)
    await receivePo(env, skuId, 4, first)
    let lot = await env.db.findLotBySku(skuId)
    expect(lot).toMatchObject({ availableQty: 4, totalQty: 4, expiryDate: first })

    await receivePo(env, skuId, 2, addDays(today, 99))
    lot = await env.db.findLotBySku(skuId)
    expect(lot).toMatchObject({ availableQty: 6, totalQty: 6, expiryDate: first })
  })

  it("合并既有无期限批次补上效期；不带效期入库不改既有效期", async () => {
    const env = makeEnv()
    const today = todayInTimezone()
    expect((await env.db.findLot(LOT2))?.expiryDate).toBeNull()
    const expiry = addDays(today, 15)
    await receivePo(env, SKU2, 1, expiry)
    expect(await env.db.findLot(LOT2)).toMatchObject({ totalQty: 51, expiryDate: expiry })
    await receivePo(env, SKU2, 1)
    expect(await env.db.findLot(LOT2)).toMatchObject({ totalQty: 52, expiryDate: expiry })
  })

  it("退货收货新建批次效期 null；换货收货同款", async () => {
    const env = makeEnv()
    const skuId = randomUUID()
    const rmaId = randomUUID()
    await env.db.saveRma({
      id: rmaId,
      tenantId: TENANT_ID,
      rmaNo: "RMA-EXP-001",
      orderId: randomUUID(),
      skuId,
      quantity: 2,
      reason: "效期退货",
      status: "approved",
      refundAmount: { amount: 100, currency: "CNY" },
      rejectReason: null,
      createdAt: new Date().toISOString(),
      receivedAt: null,
    })
    await env.rma.receiveRma(rmaId)
    expect(await env.db.findLotBySku(skuId)).toMatchObject({ totalQty: 2, expiryDate: null })

    const skuId2 = randomUUID()
    const excId = randomUUID()
    await env.db.saveExchange({
      id: excId,
      tenantId: TENANT_ID,
      exchangeNo: "EXC-EXP-001",
      orderId: randomUUID(),
      returnSkuId: skuId2,
      returnQty: 1,
      exchangeSkuId: SKU1,
      exchangeQty: 1,
      diffAmount: { amount: 0, currency: "CNY" },
      status: "approved",
      rejectReason: null,
      createdAt: new Date().toISOString(),
      receivedAt: null,
      exchangedAt: null,
    })
    await env.exchange.receiveExchange(excId)
    expect(await env.db.findLotBySku(skuId2)).toMatchObject({ totalQty: 1, expiryDate: null })
  })

  it("调拨：FEFO 选源批、目标新建批次继承效期、目标既有无期限补上", async () => {
    const env = makeEnv()
    const today = todayInTimezone()
    await setLot(env.db, LOT1, { availableQty: 10, expiryDate: addDays(today, 60) })
    const soon = await addLot(env.db, {
      skuId: SKU1,
      batchCode: "BATCH-050",
      availableQty: 10,
      expiryDate: addDays(today, 5),
    })
    const created = await env.transfer.createTransfer({
      skuId: SKU1,
      fromLocation: "主仓",
      toLocation: "华东仓",
      quantity: 3,
    })
    await env.transfer.submitTransfer(created.id)
    await env.transfer.approveTransfer(created.id)
    const completed = await env.transfer.completeTransfer(created.id)
    expect(completed.batchCode).toBe("BATCH-050")
    expect(await env.db.findLot(soon.id)).toMatchObject({ availableQty: 7, totalQty: 7 })
    const dest = (await env.db.listLots({ page: 1, pageSize: 20 })).items.find(
      (l) => l.batchCode === "BATCH-050" && l.location === "华东仓",
    )
    expect(dest).toMatchObject({ availableQty: 3, totalQty: 3, expiryDate: addDays(today, 5) })

    // 目标既有批次效期被清掉后再调拨同批：补回源批效期
    await env.inventory.updateLot(dest!.id, { expiryDate: null })
    const again = await env.transfer.createTransfer({
      skuId: SKU1,
      fromLocation: "主仓",
      toLocation: "华东仓",
      quantity: 2,
    })
    await env.transfer.submitTransfer(again.id)
    await env.transfer.approveTransfer(again.id)
    await env.transfer.completeTransfer(again.id)
    expect(await env.db.findLot(dest!.id)).toMatchObject({ totalQty: 5, expiryDate: addDays(today, 5) })
  })

  it("换货完成：FEFO 跨批扣减、过期批跳过、不足报错带非过期可用量", async () => {
    const env = makeEnv()
    const today = todayInTimezone()
    await setLot(env.db, LOT2, { availableQty: 50, expiryDate: addDays(today, -1) })
    const soon = await addLot(env.db, { skuId: SKU2, batchCode: "BATCH-003", availableQty: 2, expiryDate: addDays(today, 10) })
    const noExpiry = await addLot(env.db, { skuId: SKU2, batchCode: "BATCH-004", availableQty: 5, expiryDate: null })
    const excId = randomUUID()
    await env.db.saveExchange({
      id: excId,
      tenantId: TENANT_ID,
      exchangeNo: "EXC-EXP-002",
      orderId: randomUUID(),
      returnSkuId: SKU1,
      returnQty: 1,
      exchangeSkuId: SKU2,
      exchangeQty: 4,
      diffAmount: { amount: 0, currency: "CNY" },
      status: "received",
      rejectReason: null,
      createdAt: new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      exchangedAt: null,
    })
    await env.exchange.completeExchange(excId)
    expect(await env.db.findLot(LOT2)).toMatchObject({ availableQty: 50, totalQty: 50 })
    expect(await env.db.findLot(soon.id)).toMatchObject({ availableQty: 0, totalQty: 0 })
    expect(await env.db.findLot(noExpiry.id)).toMatchObject({ availableQty: 3, totalQty: 3 })

    const excId2 = randomUUID()
    await env.db.saveExchange({
      id: excId2,
      tenantId: TENANT_ID,
      exchangeNo: "EXC-EXP-003",
      orderId: randomUUID(),
      returnSkuId: SKU1,
      returnQty: 1,
      exchangeSkuId: SKU2,
      exchangeQty: 4,
      diffAmount: { amount: 0, currency: "CNY" },
      status: "received",
      rejectReason: null,
      createdAt: new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      exchangedAt: null,
    })
    await expect(env.exchange.completeExchange(excId2)).rejects.toMatchObject({
      code: "INSUFFICIENT_STOCK",
      status: 409,
    })
  })
})

describe("PATCH /inventory/lots/:id", () => {
  it("补录、修正、清除效期；不存在 404；权限点 stock.lots:edit", async () => {
    const { db, inventory } = makeEnv()
    const today = todayInTimezone()
    const set = await inventory.updateLot(LOT1, { expiryDate: addDays(today, 10) })
    expect(set.expiryDate).toBe(addDays(today, 10))
    expect((await db.findLot(LOT1))?.expiryDate).toBe(addDays(today, 10))
    const cleared = await inventory.updateLot(LOT1, { expiryDate: null })
    expect(cleared.expiryDate).toBeNull()
    await expect(inventory.updateLot(MISSING, { expiryDate: today })).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    })
    expect(Reflect.getMetadata(PERMISSION_KEY, InventoryController.prototype.updateLot)).toEqual([
      "stock.lots:edit",
    ])
  })
})

describe("待办效期提醒", () => {
  it("过期/临期逐批一条（文案含批次号、到期日、数量、占用量），type 过滤生效", async () => {
    const { db, dashboard } = makeEnv()
    const today = todayInTimezone()
    await setLot(db, LOT1, { availableQty: 8, reservedQty: 2, expiryDate: addDays(today, -3) })
    await setLot(db, LOT2, { availableQty: 50, expiryDate: addDays(today, 10) })
    await addLot(db, { skuId: SKU1, batchCode: "BATCH-NORMAL", availableQty: 9, expiryDate: addDays(today, 90) })
    await addLot(db, { skuId: SKU1, batchCode: "BATCH-EMPTY", availableQty: 0, expiryDate: addDays(today, -1) })
    await addLot(db, { skuId: SKU1, batchCode: "BATCH-NOEXP", availableQty: 9, expiryDate: null })

    const page = await dashboard.listTodos({ page: 1, pageSize: 20, type: "expiry" })
    expect(page.total).toBe(2)
    expect(page.items.every((t) => t.type === "expiry" && t.typeLabel === "效期" && !t.done)).toBe(true)
    const expired = page.items.find((t) => t.refNo === "BATCH-001")
    expect(expired?.cls).toBe("red")
    expect(expired?.title).toContain("已过期")
    expect(expired?.title).toContain(addDays(today, -3))
    expect(expired?.title).toContain("库存 10 件")
    expect(expired?.title).toContain("占用 2 件")
    const expiring = page.items.find((t) => t.refNo === "BATCH-002")
    expect(expiring?.cls).toBe("orange")
    expect(expiring?.title).toContain("临期")
    expect(expiring?.title).toContain("库存 50 件")

    const warnings = await dashboard.listTodos({ page: 1, pageSize: 50, type: "warning" })
    expect(warnings.items.some((t) => t.type === "expiry")).toBe(false)
    const keyword = await dashboard.listTodos({ page: 1, pageSize: 20, type: "expiry", keyword: "batch-002" })
    expect(keyword.total).toBe(1)
  })
})

describe("经营报表聚合", () => {
  async function saveOrder(
    db: InMemoryDatabase,
    input: {
      customerId?: string
      amount: number
      qty: number
      createdAt: string
      status?: "confirmed" | "cancelled"
    },
  ) {
    await db.saveOrder({
      id: randomUUID(),
      tenantId: TENANT_ID,
      orderNo: `SO-EXP-${randomUUID().slice(0, 8)}`,
      ...(input.customerId ? { customerId: input.customerId } : {}),
      status: input.status ?? "confirmed",
      lines: [
        {
          id: randomUUID(),
          skuId: SKU1,
          quantity: input.qty,
          unitPrice: { amount: Math.round(input.amount / input.qty), currency: "CNY" },
        },
      ],
      total: { amount: input.amount, currency: "CNY" },
      createdAt: input.createdAt,
    })
  }

  it("customerRanking：按金额降序聚合订单数/数量/金额，change 对上一区间，散客与取消单不进", async () => {
    const env = makeEnv()
    const today = todayInTimezone()
    const a = await env.customer.createCustomer({ code: "CUST-A", name: "客户甲", level: "regular" })
    const b = await env.customer.createCustomer({ code: "CUST-B", name: "客户乙", level: "regular" })
    // 7d 区间内：甲两单共 ¥300/3 件，乙一单 ¥100/1 件；散客与取消单不计
    await saveOrder(env.db, { customerId: a.id, amount: 20000, qty: 2, createdAt: noonIso(today) })
    await saveOrder(env.db, { customerId: a.id, amount: 10000, qty: 1, createdAt: noonIso(addDays(today, -2)) })
    await saveOrder(env.db, { customerId: b.id, amount: 10000, qty: 1, createdAt: noonIso(today) })
    await saveOrder(env.db, { amount: 99900, qty: 9, createdAt: noonIso(today) })
    await saveOrder(env.db, { customerId: b.id, amount: 50000, qty: 5, createdAt: noonIso(today), status: "cancelled" })
    // 上一等长区间（7 天前起的 7 天）：甲 ¥200，乙无
    await saveOrder(env.db, { customerId: a.id, amount: 20000, qty: 2, createdAt: noonIso(addDays(today, -10)) })

    const report = await env.dashboard.getReport("7d")
    expect(report.customerRanking).toEqual([
      { customerId: a.id, name: "客户甲", orderCount: 2, qty: 3, amount: 30000, change: 50 },
      { customerId: b.id, name: "客户乙", orderCount: 1, qty: 1, amount: 10000, change: null },
    ])
  })

  it("expiryOverview：当前批次快照对数，不随区间变化", async () => {
    const env = makeEnv()
    const today = todayInTimezone()
    await setLot(env.db, LOT1, { availableQty: 100, expiryDate: addDays(today, 5) })
    await setLot(env.db, LOT2, { availableQty: 50, expiryDate: addDays(today, -1) })
    await addLot(env.db, { skuId: SKU1, batchCode: "BATCH-NOEXP", availableQty: 7, expiryDate: null })
    await addLot(env.db, { skuId: SKU1, batchCode: "BATCH-NORMAL", availableQty: 9, expiryDate: addDays(today, 90) })
    const expected = { expiringLots: 1, expiringQty: 100, expiredLots: 1, expiredQty: 50, noExpiryLots: 1 }
    expect((await env.dashboard.getReport("7d")).expiryOverview).toEqual(expected)
    expect((await env.dashboard.getReport("12m")).expiryOverview).toEqual(expected)
  })

  it("12m：12 个按月桶 label/落桶，上一区间为再往前 12 个月；7d 仍 6 桶", async () => {
    const env = makeEnv()
    const today = todayInTimezone()
    const thisMonth = today.slice(0, 7)
    const a = await env.customer.createCustomer({ code: "CUST-12M", name: "年客户", level: "regular" })
    // 当月 ¥100、11 个月前（区间首月）¥200、12 个月前（上一区间）¥400
    await saveOrder(env.db, { customerId: a.id, amount: 10000, qty: 1, createdAt: noonIso(today) })
    await saveOrder(env.db, {
      customerId: a.id,
      amount: 20000,
      qty: 2,
      createdAt: noonIso(`${addMonths(thisMonth, -11)}-15`),
    })
    await saveOrder(env.db, {
      customerId: a.id,
      amount: 40000,
      qty: 4,
      createdAt: noonIso(`${addMonths(thisMonth, -12)}-15`),
    })

    const report = await env.dashboard.getReport("12m")
    expect(report.range).toBe("12m")
    expect(report.buckets).toHaveLength(12)
    expect(report.buckets[0]).toEqual({ label: addMonths(thisMonth, -11), amount: 20000 })
    expect(report.buckets[11]).toEqual({ label: thisMonth, amount: 10000 })
    expect(report.buckets.reduce((n, b) => n + b.amount, 0)).toBe(30000)
    expect(report.buckets.every((b) => /^\d{4}-\d{2}$/.test(b.label))).toBe(true)
    // 客户排行区间随 12m：本期 ¥300 对上一 12 个月 ¥400 → -25%
    expect(report.customerRanking).toEqual([
      { customerId: a.id, name: "年客户", orderCount: 2, qty: 3, amount: 30000, change: -25 },
    ])
    expect((await env.dashboard.getReport("7d")).buckets).toHaveLength(6)
  })

  it("采购报表 12m：12 个按月桶、供应商排行只计区间内", async () => {
    const env = makeEnv()
    const today = todayInTimezone()
    const thisMonth = today.slice(0, 7)
    const supplierId = randomUUID()
    await env.db.saveSupplier({
      id: supplierId,
      tenantId: TENANT_ID,
      code: "SUP-12M",
      name: "年供货商",
      rating: 4,
      enabled: true,
    })
    const savePo = async (amount: number, createdAt: string) => {
      await env.db.savePurchaseOrder({
        id: randomUUID(),
        tenantId: TENANT_ID,
        orderNo: `PO-EXP-${randomUUID().slice(0, 8)}`,
        supplierId,
        status: "received",
        lines: [
          {
            id: randomUUID(),
            skuId: SKU1,
            quantity: 1,
            receivedQty: 1,
            unitPrice: { amount, currency: "CNY" },
          },
        ],
        total: { amount, currency: "CNY" },
        rejectReason: null,
        createdAt,
      })
    }
    await savePo(50000, noonIso(today))
    await savePo(70000, noonIso(`${addMonths(thisMonth, -11)}-15`))
    await savePo(90000, noonIso(`${addMonths(thisMonth, -12)}-15`))

    const report = await env.dashboard.getPurchaseReport("12m")
    expect(report.range).toBe("12m")
    expect(report.buckets).toHaveLength(12)
    expect(report.buckets[0]).toEqual({ label: addMonths(thisMonth, -11), amount: 70000 })
    expect(report.buckets[11]).toEqual({ label: thisMonth, amount: 50000 })
    expect(report.buckets.reduce((n, b) => n + b.amount, 0)).toBe(120000)
    expect(report.supplierRanking).toEqual([
      { supplierId, name: "年供货商", amount: 120000, count: 2 },
    ])
    expect((await env.dashboard.getPurchaseReport("30d")).buckets).toHaveLength(6)
  })
})
