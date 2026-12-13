import { describe, expect, it } from "vitest"
import { CustomerService } from "../src/application/customer.service"
import { PriceTierService } from "../src/application/price-tier.service"
import { QuotationService } from "../src/application/quotation.service"
import { SalesService } from "../src/application/sales.service"
import { addDays, dateInTimezone, todayInTimezone } from "../src/domain/timezone"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"

/**
 * 报价转单锁价 + 有效期：
 * - 转单按报价行单价成交，现行阶梯价涨跌都不影响订单价与总额，
 *   信用额度按报价总额校验，库存占用仍走建单原核；
 * - 建报价未填 validUntil 默认上海时区今天 +30 天日终，填了用填的；
 * - 过期只拦转单（QUOTATION_EXPIRED），发送 / 确认不拦；
 *   存量 validUntil=null 视为不过期。
 * 种子 SKU-001 现行价 ¥199（19900 分），以下金额均以分计。
 */

function makeEnv() {
  const db = new InMemoryDatabase()
  const sales = new SalesService(db)
  return {
    db,
    sales,
    customers: new CustomerService(db),
    tiers: new PriceTierService(db),
    quotations: new QuotationService(db, sales),
  }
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

const cny = (amount: number) => ({ amount, currency: "CNY" })

describe("报价转单按报价价", () => {
  it("报价后现行价上涨，转单仍按报价价成交且照常占用库存", async () => {
    const { db, quotations, tiers } = makeEnv()
    const sku = await firstSku(db)
    const before = await lotFor(db, sku.id)

    const quotation = await quotations.createQuotation({ lines: [{ skuId: sku.id, quantity: 2 }] })
    expect(quotation.lines[0].unitPrice.amount).toBe(19900)
    await quotations.sendQuotation(quotation.id)

    // 报价后涨价：阶梯价 ¥299 起订 1 件，现行取价已变
    await tiers.createPriceTier({ skuId: sku.id, minQty: 1, price: cny(29900) })

    const order = await quotations.convertQuotation(quotation.id)
    expect(order.lines[0].unitPrice.amount).toBe(19900)
    expect(order.total.amount).toBe(39800)
    expect(order.total.amount).toBe(quotation.total.amount)

    const after = await lotFor(db, sku.id)
    expect(after.reservedQty).toBe(before.reservedQty + 2)
    expect(after.availableQty).toBe(before.availableQty - 2)
  })

  it("报价后现行价下跌，转单仍按报价价成交（不按低价重定价）", async () => {
    const { db, quotations, tiers } = makeEnv()
    const sku = await firstSku(db)

    const quotation = await quotations.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await quotations.sendQuotation(quotation.id)
    await tiers.createPriceTier({ skuId: sku.id, minQty: 1, price: cny(9900) })

    const order = await quotations.convertQuotation(quotation.id)
    expect(order.lines[0].unitPrice.amount).toBe(19900)
    expect(order.total.amount).toBe(19900)
  })

  it("同 SKU 多行不同报价价，转单逐行保留", async () => {
    const { db, quotations, tiers } = makeEnv()
    const sku = await firstSku(db)
    const tier = await tiers.createPriceTier({ skuId: sku.id, minQty: 5, price: cny(17900) })

    const quotation = await quotations.createQuotation({
      lines: [
        { skuId: sku.id, quantity: 1 },
        { skuId: sku.id, quantity: 5 },
      ],
    })
    expect(quotation.lines.map((l) => l.unitPrice.amount)).toEqual([19900, 17900])
    await quotations.sendQuotation(quotation.id)

    // 报价后阶梯价与现行价都变：改档价并加一条起订 1 件的高价档
    await tiers.updatePriceTier(tier.id, { price: cny(99900) })
    await tiers.createPriceTier({ skuId: sku.id, minQty: 1, price: cny(29900) })

    const order = await quotations.convertQuotation(quotation.id)
    expect(order.lines.map((l) => l.unitPrice.amount)).toEqual([19900, 17900])
    expect(order.total.amount).toBe(19900 + 17900 * 5)
    expect(order.total.amount).toBe(quotation.total.amount)
  })

  it("信用额度按报价总额校验：现行价涨过额度、报价价未超，放行", async () => {
    const { db, quotations, tiers, customers } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-QT1",
      name: "锁价客户",
      creditLimit: cny(25000),
    })

    const quotation = await quotations.createQuotation({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    await quotations.sendQuotation(quotation.id)
    // 现行价涨到 ¥299 > 额度 ¥250；若按现行价重定价会被额度拦下
    await tiers.createPriceTier({ skuId: sku.id, minQty: 1, price: cny(29900) })

    const order = await quotations.convertQuotation(quotation.id)
    expect(order.total.amount).toBe(19900)
    expect(order.customerId).toBe(customer.id)
  })

  it("信用额度按报价总额校验：现行价跌破额度、报价价超额，拦截且报价不动", async () => {
    const { db, quotations, tiers, customers } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-QT2",
      name: "超额客户",
      creditLimit: cny(15000),
    })

    const quotation = await quotations.createQuotation({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    await quotations.sendQuotation(quotation.id)
    // 现行价跌到 ¥99 < 额度 ¥150；若按现行价重定价会误放行
    await tiers.createPriceTier({ skuId: sku.id, minQty: 1, price: cny(9900) })

    await expect(quotations.convertQuotation(quotation.id)).rejects.toMatchObject({
      code: "CREDIT_LIMIT_EXCEEDED",
      status: 409,
    })
    const after = await quotations.findQuotation(quotation.id)
    expect(after.status).toBe("sent")
    expect(after.convertedOrderId ?? null).toBeNull()
    expect((await db.listOrders({ page: 1, pageSize: 20 })).total).toBe(0)
  })
})

describe("报价有效期", () => {
  it("未填 validUntil 默认上海时区今天 +30 天日终；传 null 同样按未填", async () => {
    const { db, quotations } = makeEnv()
    const sku = await firstSku(db)

    const beforeDate = todayInTimezone()
    const quotation = await quotations.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    const afterDate = todayInTimezone()

    expect(quotation.validUntil).toBeTruthy()
    // 到期日 = 上海今天 +30 天（容忍跨午夜运行），且为日终 23:59:59.999 CST = 15:59:59.999Z
    expect([addDays(beforeDate, 30), addDays(afterDate, 30)]).toContain(
      dateInTimezone(quotation.validUntil!),
    )
    expect(quotation.validUntil!.endsWith("T15:59:59.999Z")).toBe(true)

    const explicitNull = await quotations.createQuotation({
      validUntil: null,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    expect(explicitNull.validUntil).toBeTruthy()
    expect(explicitNull.validUntil!.endsWith("T15:59:59.999Z")).toBe(true)
  })

  it("填了 validUntil 用填的，未过期可正常转单", async () => {
    const { db, quotations } = makeEnv()
    const sku = await firstSku(db)
    const validUntil = new Date(Date.now() + 7 * 86400000).toISOString()

    const quotation = await quotations.createQuotation({
      validUntil,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    expect(quotation.validUntil).toBe(validUntil)

    await quotations.sendQuotation(quotation.id)
    const order = await quotations.convertQuotation(quotation.id)
    expect(order.total.amount).toBe(19900)
  })

  it("已过期报价：发送 / 确认不拦，转单抛 QUOTATION_EXPIRED 且报价与库存不动", async () => {
    const { db, quotations } = makeEnv()
    const sku = await firstSku(db)
    const before = await lotFor(db, sku.id)
    const validUntil = new Date(Date.now() - 86400000).toISOString()

    const quotation = await quotations.createQuotation({
      validUntil,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    expect(quotation.validUntil).toBe(validUntil)

    // 只拦转单：发送、确认照常
    expect((await quotations.sendQuotation(quotation.id)).status).toBe("sent")
    expect((await quotations.confirmQuotation(quotation.id)).status).toBe("confirmed")

    await expect(quotations.convertQuotation(quotation.id)).rejects.toMatchObject({
      code: "QUOTATION_EXPIRED",
      status: 409,
      message: "报价已过期，请重新报价或修改有效期后再转单",
    })

    const after = await quotations.findQuotation(quotation.id)
    expect(after.status).toBe("confirmed")
    expect(after.convertedOrderId ?? null).toBeNull()
    expect((await db.listOrders({ page: 1, pageSize: 20 })).total).toBe(0)
    const lotAfter = await lotFor(db, sku.id)
    expect(lotAfter.reservedQty).toBe(before.reservedQty)
    expect(lotAfter.availableQty).toBe(before.availableQty)
  })

  it("存量报价 validUntil=null 视为不过期，转单行为不变", async () => {
    const { db, quotations } = makeEnv()
    const sku = await firstSku(db)

    const quotation = await quotations.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] })
    // 模拟 Wave 0 之前落库的存量报价：validUntil 为 null
    await db.saveQuotation({ ...quotation, validUntil: null })
    expect((await quotations.findQuotation(quotation.id)).validUntil).toBeNull()

    await quotations.sendQuotation(quotation.id)
    const order = await quotations.convertQuotation(quotation.id)
    expect(order.total.amount).toBe(19900)
    expect((await quotations.findQuotation(quotation.id)).convertedOrderId).toBe(order.id)
  })
})
