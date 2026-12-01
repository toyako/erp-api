import { ORDER_TRANSITIONS } from "@erp/contracts"
import { describe, expect, it } from "vitest"
import { addMoney, multiplyMoney, zeroMoney } from "../src/domain/money"
import { canTransition } from "../src/domain/state-machine"
import { findWarehouseByCodeOrName, lotBelongsToWarehouse, resolveDefaultLocationCode } from "../src/domain/warehouse-location"
import { TENANT_ID } from "../src/application/sales.service"
import { SalesService } from "../src/application/sales.service"
import { DomainError } from "../src/domain/ports"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"
import { MockPaymentGateway } from "../src/infrastructure/mock-payment.gateway"

function makeService() {
  const db = new InMemoryDatabase()
  return { db, service: new SalesService(db, new MockPaymentGateway()) }
}

async function firstSku(db: InMemoryDatabase) {
  const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[0]
  if (!sku) throw new Error("演示数据缺少 SKU")
  return sku
}

describe("金额值对象", () => {
  it("按最小货币单位整数运算", () => {
    expect(multiplyMoney({ amount: 19900, currency: "CNY" }, 2)).toEqual({ amount: 39800, currency: "CNY" })
    expect(addMoney(zeroMoney(), { amount: 500, currency: "CNY" })).toEqual({ amount: 500, currency: "CNY" })
  })

  it("拒绝非正数数量与币种混算", () => {
    expect(() => multiplyMoney({ amount: 100, currency: "CNY" }, 0)).toThrow()
    expect(() => addMoney({ amount: 1, currency: "CNY" }, { amount: 1, currency: "USD" })).toThrow()
  })
})

describe("订单状态机", () => {
  it("允许合法迁移", () => {
    expect(canTransition(ORDER_TRANSITIONS, "draft", "confirmed")).toBe(true)
    expect(canTransition(ORDER_TRANSITIONS, "confirmed", "paid")).toBe(true)
    expect(canTransition(ORDER_TRANSITIONS, "paid", "fulfilled")).toBe(true)
  })

  it("终态不可回退", () => {
    expect(canTransition(ORDER_TRANSITIONS, "fulfilled", "paid")).toBe(false)
    expect(canTransition(ORDER_TRANSITIONS, "cancelled", "confirmed")).toBe(false)
  })
})

describe("SalesService", () => {
  it("金额由价格表计算，下单即占用库存且总量不变", async () => {
    const { db, service } = makeService()
    const sku = await firstSku(db)
    const before = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!

    const order = await service.createOrder({ lines: [{ skuId: sku.id, quantity: 2 }] })
    const after = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!

    expect(order.total.amount).toBe(39800)
    expect(order.status).toBe("draft")
    expect(after.reservedQty).toBe(before.reservedQty + 2)
    expect(after.availableQty).toBe(before.availableQty - 2)
    expect(after.totalQty).toBe(before.totalQty)
    expect((await service.confirmOrder(order.id)).status).toBe("confirmed")
  })

  it("库存不足时抛领域异常并回滚事务", async () => {
    const { db, service } = makeService()
    const sku = await firstSku(db)
    const before = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!

    await expect(
      service.createOrder({ lines: [{ skuId: sku.id, quantity: 99999 }] })
    ).rejects.toMatchObject({ code: "INSUFFICIENT_STOCK" })

    const after = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!
    expect(after.reservedQty).toBe(before.reservedQty)
    expect(after.availableQty).toBe(before.availableQty)
  })

  it("收款与履约按状态机推进，终态拒绝重复收款", async () => {
    const { db, service } = makeService()
    const sku = await firstSku(db)
    const order = await service.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })

    await expect(service.payOrder(order.id)).rejects.toBeInstanceOf(DomainError)
    await service.confirmOrder(order.id)
    expect((await service.payOrder(order.id)).status).toBe("paid")
    expect((await service.fulfillOrder(order.id)).status).toBe("fulfilled")
    await expect(service.payOrder(order.id)).rejects.toBeInstanceOf(DomainError)
  })

  it("取消释放占用库存回可用量，总量不变；已收款不可取消", async () => {
    const { db, service } = makeService()
    const sku = await firstSku(db)
    const before = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!

    const order = await service.createOrder({ lines: [{ skuId: sku.id, quantity: 2 }] })
    expect((await service.cancelOrder(order.id)).status).toBe("cancelled")
    const afterCancel = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!
    expect(afterCancel.reservedQty).toBe(before.reservedQty)
    expect(afterCancel.availableQty).toBe(before.availableQty)
    expect(afterCancel.totalQty).toBe(before.totalQty)

    const paid = await service.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await service.confirmOrder(paid.id)
    await service.payOrder(paid.id)
    await expect(service.cancelOrder(paid.id)).rejects.toBeInstanceOf(DomainError)
  })

  it("同一 SKU 在两个仓都有批次时，建单占用与取消释放命中同一批次", async () => {
    const { db, service } = makeService()
    const sku = await firstSku(db)
    const seedLot = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!
    // 补一个同批次号、不同库位的批次（与线上调拨后主仓/华东仓两批同款）；
    // 按批次号、库位排序它在前，占用与释放都应落在这里。
    const secondLot = {
      ...seedLot,
      id: "00000000-0000-4000-8000-000000000299",
      location: "WH002",
      availableQty: 10,
      reservedQty: 0,
      totalQty: 10,
    }
    await db.saveLot(secondLot)

    const order = await service.createOrder({ lines: [{ skuId: sku.id, quantity: 2 }] })
    const lotsAfterCreate = (await db.listLots({ page: 1, pageSize: 20 })).items.filter((lot) => lot.skuId === sku.id)
    const firstAfterCreate = lotsAfterCreate.find((lot) => lot.id === secondLot.id)!
    const otherAfterCreate = lotsAfterCreate.find((lot) => lot.id === seedLot.id)!
    expect(firstAfterCreate.reservedQty).toBe(2)
    expect(firstAfterCreate.availableQty).toBe(8)
    expect(otherAfterCreate.reservedQty).toBe(seedLot.reservedQty)
    expect(otherAfterCreate.availableQty).toBe(seedLot.availableQty)

    expect((await service.cancelOrder(order.id)).status).toBe("cancelled")
    const lotsAfterCancel = (await db.listLots({ page: 1, pageSize: 20 })).items.filter((lot) => lot.skuId === sku.id)
    const firstAfterCancel = lotsAfterCancel.find((lot) => lot.id === secondLot.id)!
    const otherAfterCancel = lotsAfterCancel.find((lot) => lot.id === seedLot.id)!
    expect(firstAfterCancel.reservedQty).toBe(0)
    expect(firstAfterCancel.availableQty).toBe(10)
    expect(firstAfterCancel.totalQty).toBe(10)
    expect(otherAfterCancel.reservedQty).toBe(seedLot.reservedQty)
    expect(otherAfterCancel.availableQty).toBe(seedLot.availableQty)
    expect(otherAfterCancel.totalQty).toBe(seedLot.totalQty)
  })

  it("履约扣减占用库存与总量，可用量不变", async () => {
    const { db, service } = makeService()
    const sku = await firstSku(db)
    const before = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!

    const order = await service.createOrder({ lines: [{ skuId: sku.id, quantity: 2 }] })
    await service.confirmOrder(order.id)
    await service.payOrder(order.id)
    expect((await service.fulfillOrder(order.id)).status).toBe("fulfilled")
    const after = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!
    expect(after.reservedQty).toBe(before.reservedQty)
    expect(after.availableQty).toBe(before.availableQty - 2)
    expect(after.totalQty).toBe(before.totalQty - 2)
  })
})

describe("库位解析（编码或名称）", () => {
  it("按编码或名称都能解析到仓库；批次按编码或名称都算属于该仓库", async () => {
    const db = new InMemoryDatabase()
    await db.saveWarehouse({ id: "00000000-0000-4000-8000-000000000612", tenantId: TENANT_ID, code: "WH009", name: "测试仓", enabled: true })
    const byCode = await findWarehouseByCodeOrName(db, "WH009")
    expect(byCode?.name).toBe("测试仓")
    const byName = await findWarehouseByCodeOrName(db, "测试仓")
    expect(byName?.code).toBe("WH009")
    expect(await findWarehouseByCodeOrName(db, "不存在的仓")).toBeNull()
    const wh = byCode!
    expect(lotBelongsToWarehouse("WH009", wh)).toBe(true)
    expect(lotBelongsToWarehouse("测试仓", wh)).toBe(true)
    expect(lotBelongsToWarehouse("华东仓", wh)).toBe(false)
  })

  it("入库默认库位解析成仓库编码；解析不到回落原值", async () => {
    const db = new InMemoryDatabase()
    await db.saveWarehouse({ id: "00000000-0000-4000-8000-000000000613", tenantId: TENANT_ID, code: "WH009", name: "测试仓", enabled: true })
    expect(await resolveDefaultLocationCode(db, "测试仓")).toBe("WH009")
    expect(await resolveDefaultLocationCode(db, "WH009")).toBe("WH009")
    expect(await resolveDefaultLocationCode(db, "不存在的仓")).toBe("不存在的仓")
  })
})
