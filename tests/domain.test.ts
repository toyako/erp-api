import { ORDER_TRANSITIONS, QUOTATION_TRANSITIONS } from "@erp/contracts"
import { describe, expect, it } from "vitest"
import { addMoney, multiplyMoney, zeroMoney } from "../src/domain/money"
import { canTransition } from "../src/domain/state-machine"
import { findWarehouseByCodeOrName, lotBelongsToWarehouse, resolveDefaultLocationCode } from "../src/domain/warehouse-location"
import { TENANT_ID } from "../src/application/sales.service"
import { SalesService } from "../src/application/sales.service"
import { QuotationService } from "../src/application/quotation.service"
import { ReceiptVoucherService } from "../src/application/receipt-voucher.service"
import { PriceTierService } from "../src/application/price-tier.service"
import { DomainError } from "../src/domain/ports"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"
import { payOrderInFull } from "./finance-helpers"

function makeService() {
  const db = new InMemoryDatabase()
  return { db, service: new SalesService(db) }
}

function makeQuotationService() {
  const db = new InMemoryDatabase()
  const sales = new SalesService(db)
  return { db, sales, service: new QuotationService(db, sales), tiers: new PriceTierService(db) }
}

async function firstSku(db: InMemoryDatabase) {
  const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[0]
  if (!sku) throw new Error("演示数据缺少 SKU")
  return sku
}

async function lotFor(db: InMemoryDatabase, skuId: string) {
  const lot = (await db.listLots({ page: 1, pageSize: 20 })).items.find((l) => l.skuId === skuId)
  if (!lot) throw new Error("演示数据缺少批次")
  return lot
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

  it("收款与履约按状态机推进：草稿单收款只记钱不核销，确认后核销推 paid，终态拒绝再核销", async () => {
    const { db, service } = makeService()
    const sku = await firstSku(db)
    const order = await service.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    const receipts = new ReceiptVoucherService(db)

    // 草稿单：收款单能确认记钱，但不自动核销、订单仍是草稿
    const draftVoucher = await receipts.createReceiptVoucher({ orderId: order.id, amount: order.total, method: "bank" })
    await receipts.updateReceiptVoucher(draftVoucher.id, { status: "confirmed" })
    expect((await db.findOrder(order.id))?.status).toBe("draft")
    expect((await receipts.findReceiptVoucher(draftVoucher.id)).allocatedAmount).toBeUndefined()

    // 订单确认后，草稿期收的钱可核销到订单，满额推 paid
    await service.confirmOrder(order.id)
    const allocated = await receipts.updateReceiptVoucher(draftVoucher.id, {
      allocation: { orderId: order.id, amount: order.total },
    })
    expect(allocated.allocatedAmount).toEqual(order.total)
    expect((await db.findOrder(order.id))?.status).toBe("paid")
    expect((await service.fulfillOrder(order.id)).status).toBe("fulfilled")

    // 终态订单拒绝再核销（收款单本身仍可确认记钱，钱留在未核销余额里）
    const late = await receipts.createReceiptVoucher({ orderId: order.id, amount: order.total, method: "bank" })
    await receipts.updateReceiptVoucher(late.id, { status: "confirmed" })
    await expect(
      receipts.updateReceiptVoucher(late.id, { allocation: { orderId: order.id, amount: order.total } }),
    ).rejects.toBeInstanceOf(DomainError)
    expect((await db.findOrder(order.id))?.status).toBe("fulfilled")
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
    await payOrderInFull(db, paid.id)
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
    await payOrderInFull(db, order.id)
    expect((await service.fulfillOrder(order.id)).status).toBe("fulfilled")
    const after = (await db.listLots({ page: 1, pageSize: 20 })).items.find((lot) => lot.skuId === sku.id)!
    expect(after.reservedQty).toBe(before.reservedQty)
    expect(after.availableQty).toBe(before.availableQty - 2)
    expect(after.totalQty).toBe(before.totalQty - 2)
  })
})

describe("报价状态机", () => {
  it("允许合法迁移，终态不可回退", () => {
    expect(canTransition(QUOTATION_TRANSITIONS, "draft", "sent")).toBe(true)
    expect(canTransition(QUOTATION_TRANSITIONS, "sent", "confirmed")).toBe(true)
    expect(canTransition(QUOTATION_TRANSITIONS, "draft", "expired")).toBe(true)
    expect(canTransition(QUOTATION_TRANSITIONS, "draft", "confirmed")).toBe(false)
    expect(canTransition(QUOTATION_TRANSITIONS, "confirmed", "sent")).toBe(false)
    expect(canTransition(QUOTATION_TRANSITIONS, "expired", "sent")).toBe(false)
  })
})

describe("QuotationService", () => {
  it("建报价不占库存；草稿→发送→确认→转订单成功，转单才占用库存", async () => {
    const { db, service } = makeQuotationService()
    const sku = await firstSku(db)
    const before = await lotFor(db, sku.id)

    const quotation = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 2 }] })
    expect(quotation.status).toBe("draft")
    expect(quotation.quotationNo).toMatch(/^QT-\d{8}-\d{4}$/)
    expect(quotation.total.amount).toBe(39800)
    expect(quotation.lines[0].unitPrice.amount).toBe(19900)
    const afterCreate = await lotFor(db, sku.id)
    expect(afterCreate.reservedQty).toBe(before.reservedQty)
    expect(afterCreate.availableQty).toBe(before.availableQty)
    expect(afterCreate.totalQty).toBe(before.totalQty)

    expect((await service.sendQuotation(quotation.id)).status).toBe("sent")
    const afterSend = await lotFor(db, sku.id)
    expect(afterSend.reservedQty).toBe(before.reservedQty)
    expect((await service.confirmQuotation(quotation.id)).status).toBe("confirmed")
    const afterConfirm = await lotFor(db, sku.id)
    expect(afterConfirm.reservedQty).toBe(before.reservedQty)

    const order = await service.convertQuotation(quotation.id)
    expect(order.status).toBe("draft")
    expect(order.orderNo).toMatch(/^SO-\d{8}-\d{4}$/)
    expect(order.total.amount).toBe(39800)
    expect(order.lines).toHaveLength(1)
    expect(order.lines[0].skuId).toBe(sku.id)
    expect(order.lines[0].quantity).toBe(2)
    const converted = await service.findQuotation(quotation.id)
    expect(converted.status).toBe("confirmed")
    expect(converted.convertedOrderId).toBe(order.id)
    const afterConvert = await lotFor(db, sku.id)
    expect(afterConvert.reservedQty).toBe(before.reservedQty + 2)
    expect(afterConvert.availableQty).toBe(before.availableQty - 2)
    expect(afterConvert.totalQty).toBe(before.totalQty)
  })

  it("已转报价的列表与详情带转单号，未转的不带", async () => {
    const { db, service } = makeQuotationService()
    const sku = await firstSku(db)
    const plain = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    const listedBefore = await service.listQuotations({ page: 1, pageSize: 20 })
    expect(listedBefore.items.find(q => q.id === plain.id)?.convertedOrderNo).toBeUndefined()
    expect((await service.findQuotation(plain.id)).convertedOrderNo).toBeUndefined()

    await service.sendQuotation(plain.id)
    const order = await service.convertQuotation(plain.id)
    const listed = await service.listQuotations({ page: 1, pageSize: 20 })
    expect(listed.items.find(q => q.id === plain.id)?.convertedOrderNo).toBe(order.orderNo)
    expect((await service.findQuotation(plain.id)).convertedOrderNo).toBe(order.orderNo)
  })

  it("重复转单被拒绝，报价与库存不动", async () => {
    const { db, service } = makeQuotationService()
    const sku = await firstSku(db)
    const before = await lotFor(db, sku.id)
    const quotation = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 2 }] })
    await service.sendQuotation(quotation.id)
    const order = await service.convertQuotation(quotation.id)

    await expect(service.convertQuotation(quotation.id)).rejects.toMatchObject({
      code: "INVALID_STATE",
      status: 409,
    })
    const after = await service.findQuotation(quotation.id)
    expect(after.status).toBe("confirmed")
    expect(after.convertedOrderId).toBe(order.id)
    const lotAfter = await lotFor(db, sku.id)
    expect(lotAfter.reservedQty).toBe(before.reservedQty + 2)
    expect(lotAfter.availableQty).toBe(before.availableQty - 2)
  })

  it("失效后不可转单、不可发送；草稿直接确认、已确认再发送均被拒绝", async () => {
    const { db, service } = makeQuotationService()
    const sku = await firstSku(db)

    const expired = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    expect((await service.expireQuotation(expired.id)).status).toBe("expired")
    await expect(service.sendQuotation(expired.id)).rejects.toBeInstanceOf(DomainError)
    await expect(service.convertQuotation(expired.id)).rejects.toMatchObject({
      code: "INVALID_STATE",
      status: 409,
    })

    const draft = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await expect(service.confirmQuotation(draft.id)).rejects.toBeInstanceOf(DomainError)
    await expect(service.convertQuotation(draft.id)).rejects.toMatchObject({
      code: "INVALID_STATE",
      status: 409,
    })

    const confirmed = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await service.sendQuotation(confirmed.id)
    await service.confirmQuotation(confirmed.id)
    await expect(service.sendQuotation(confirmed.id)).rejects.toBeInstanceOf(DomainError)
    await expect(service.expireQuotation(confirmed.id)).rejects.toBeInstanceOf(DomainError)
  })

  it("建报价用阶梯价取价，无档回落现行价", async () => {
    const { db, service, tiers } = makeQuotationService()
    const sku = await firstSku(db)
    await tiers.createPriceTier({ skuId: sku.id, minQty: 5, price: { amount: 17900, currency: "CNY" } })

    const withTier = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 5 }] })
    expect(withTier.lines[0].unitPrice.amount).toBe(17900)
    expect(withTier.total.amount).toBe(89500)

    const fallback = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    expect(fallback.lines[0].unitPrice.amount).toBe(19900)
    expect(fallback.total.amount).toBe(19900)
  })

  it("仅草稿可改：改行重算价格；已发送不可改；客户与 SKU 不存在报 404", async () => {
    const { db, service } = makeQuotationService()
    const sku = await firstSku(db)
    const quotation = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    const updated = await service.updateQuotation(quotation.id, {
      lines: [{ skuId: sku.id, quantity: 3 }],
    })
    expect(updated.status).toBe("draft")
    expect(updated.total.amount).toBe(59700)
    expect(updated.quotationNo).toBe(quotation.quotationNo)

    await service.sendQuotation(quotation.id)
    await expect(
      service.updateQuotation(quotation.id, { lines: [{ skuId: sku.id, quantity: 1 }] }),
    ).rejects.toMatchObject({ code: "INVALID_STATE", status: 409 })

    await expect(
      service.createQuotation({
        customerId: "00000000-0000-4000-8000-000000000099",
        lines: [{ skuId: sku.id, quantity: 1 }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 })
    await expect(
      service.createQuotation({
        lines: [{ skuId: "00000000-0000-4000-8000-000000000099", quantity: 1 }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 })
    await expect(service.findQuotation("00000000-0000-4000-8000-000000000099")).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    })
  })

  it("转单库存不足时报价不动（事务回滚）", async () => {
    const { db, service } = makeQuotationService()
    const sku = await firstSku(db)
    const before = await lotFor(db, sku.id)
    const quotation = await service.createQuotation({ lines: [{ skuId: sku.id, quantity: 99999 }] })
    await service.sendQuotation(quotation.id)

    await expect(service.convertQuotation(quotation.id)).rejects.toMatchObject({
      code: "INSUFFICIENT_STOCK",
    })
    const after = await service.findQuotation(quotation.id)
    expect(after.status).toBe("sent")
    expect(after.convertedOrderId).toBeUndefined()
    const lotAfter = await lotFor(db, sku.id)
    expect(lotAfter.reservedQty).toBe(before.reservedQty)
    expect(lotAfter.availableQty).toBe(before.availableQty)
    expect((await db.listOrders({ page: 1, pageSize: 20 })).total).toBe(0)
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
