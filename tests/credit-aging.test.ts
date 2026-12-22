import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { CreditService } from "../src/application/credit.service"
import { CustomerService } from "../src/application/customer.service"
import { QuotationService } from "../src/application/quotation.service"
import { SalesService } from "../src/application/sales.service"
import { TENANT_ID } from "../src/domain/tenant"
import { agingBucket, calcAgeDays } from "../src/domain/credit"
import { addDays, todayInTimezone } from "../src/domain/timezone"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"
import { payOrderInFull } from "./finance-helpers"

/**
 * 客户信用额度与账龄分析：
 * 已用额度含草稿（建单即占、取消释放），应收/账龄不含草稿；
 * 单订单 unsettled 复用 finance.receivableAmounts（分界前旧单 unsettled=0）。
 * 种子 SKU-001 现行价 ¥199（19900 分），以下金额均以分计。
 */

function makeEnv() {
  const db = new InMemoryDatabase()
  const sales = new SalesService(db)
  return {
    db,
    sales,
    customers: new CustomerService(db),
    credit: new CreditService(db),
    quotations: new QuotationService(db, sales),
  }
}

async function firstSku(db: InMemoryDatabase) {
  const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[0]
  if (!sku) throw new Error("演示数据缺少 SKU")
  return sku
}

const cny = (amount: number) => ({ amount, currency: "CNY" })

/** 上海自然日 age 天前正午（UTC 04:00）的 ISO，账龄恰为 age 天，与运行时刻无关 */
function daysAgoIso(age: number) {
  return `${addDays(todayInTimezone(), -age)}T04:00:00.000Z`
}

let fakeSeq = 0
async function fakeOrder(
  db: InMemoryDatabase,
  customerId: string,
  status: "draft" | "confirmed" | "paid" | "fulfilled",
  totalAmount: number,
  ageDaysAgo: number,
) {
  fakeSeq += 1
  const order = {
    id: randomUUID(),
    tenantId: TENANT_ID,
    orderNo: `SO-FAKE-${fakeSeq}`,
    customerId,
    status,
    lines: [
      {
        id: randomUUID(),
        skuId: "00000000-0000-4000-8000-000000000101",
        quantity: 1,
        unitPrice: cny(totalAmount),
      },
    ],
    total: cny(totalAmount),
    createdAt: daysAgoIso(ageDaysAgo),
  }
  await db.saveOrder(order)
  return order
}

describe("信用额度建单校验", () => {
  it("超额度建单 409 且无订单/占用残留，提示含客户名与金额", async () => {
    const { db, sales, customers } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-CR1",
      name: "额度客户",
      creditLimit: cny(19900),
    })
    expect(customer.creditLimit).toEqual(cny(19900))

    await sales.createOrder({ customerId: customer.id, lines: [{ skuId: sku.id, quantity: 1 }] })
    const lotBefore = (await db.listLots({ page: 1, pageSize: 20 })).items.find(
      (lot) => lot.skuId === sku.id,
    )!

    await expect(
      sales.createOrder({ customerId: customer.id, lines: [{ skuId: sku.id, quantity: 1 }] }),
    ).rejects.toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", status: 409 })
    await expect(
      sales.createOrder({ customerId: customer.id, lines: [{ skuId: sku.id, quantity: 1 }] }),
    ).rejects.toThrow(/额度客户.*¥199\.00.*已用.*本单.*超出.*先收款核销或调高额度/)

    // 事务回滚：订单仍只有 1 张，占用明细与批次占用量不变
    expect((await db.listOrders({ page: 1, pageSize: 20 })).total).toBe(1)
    expect((await db.listReservations({ page: 1, pageSize: 20 })).total).toBe(1)
    const lotAfter = (await db.listLots({ page: 1, pageSize: 20 })).items.find(
      (lot) => lot.skuId === sku.id,
    )!
    expect(lotAfter.reservedQty).toBe(lotBefore.reservedQty)
    expect(lotAfter.availableQty).toBe(lotBefore.availableQty)
  })

  it("不超放行，等号（已用+本单=额度）放行", async () => {
    const { db, sales, customers } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-CR2",
      name: "等号客户",
      creditLimit: cny(39800),
    })
    const order = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 2 }],
    })
    expect(order.total.amount).toBe(39800)
    expect(order.status).toBe("draft")
  })

  it("零额度冻结：limit=0 时任何新单都被拦", async () => {
    const { db, sales, customers } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-CR0",
      name: "冻结客户",
      creditLimit: cny(0),
    })
    await expect(
      sales.createOrder({ customerId: customer.id, lines: [{ skuId: sku.id, quantity: 1 }] }),
    ).rejects.toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", status: 409 })
  })

  it("不限额客户（creditLimit=null）不受影响，散客不校验", async () => {
    const { db, sales, customers } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({ code: "CUST-CR3", name: "不限额客户" })
    expect(customer.creditLimit).toBeNull()
    const big = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 10 }],
    })
    expect(big.total.amount).toBe(199000)
    const walkIn = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 10 }] })
    expect(walkIn.customerId).toBeUndefined()
  })

  it("收款核销后额度释放，可再下单", async () => {
    const { db, sales, customers } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-CR4",
      name: "回款客户",
      creditLimit: cny(19900),
    })
    const first = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    await sales.confirmOrder(first.id)
    await payOrderInFull(db, first.id)
    const second = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    expect(second.status).toBe("draft")
  })

  it("取消草稿释放额度", async () => {
    const { db, sales, customers } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-CR5",
      name: "取消客户",
      creditLimit: cny(19900),
    })
    const first = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    await sales.cancelOrder(first.id)
    const second = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    expect(second.status).toBe("draft")
  })

  it("报价转单超额度拦截，报价不动", async () => {
    const { db, sales, customers, quotations } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-CR6",
      name: "报价客户",
      creditLimit: cny(19900),
    })
    await sales.createOrder({ customerId: customer.id, lines: [{ skuId: sku.id, quantity: 1 }] })
    const quotation = await quotations.createQuotation({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    await quotations.sendQuotation(quotation.id)
    await expect(quotations.convertQuotation(quotation.id)).rejects.toMatchObject({
      code: "CREDIT_LIMIT_EXCEEDED",
      status: 409,
    })
    const after = await quotations.findQuotation(quotation.id)
    expect(after.status).toBe("sent")
    expect(after.convertedOrderId ?? null).toBeNull()
    expect((await db.listOrders({ page: 1, pageSize: 20 })).total).toBe(1)
  })

  it("分界前旧单（paid 无核销）不占额度、不进应收", async () => {
    const { db, sales, customers, credit } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-CR7",
      name: "旧单客户",
      creditLimit: cny(19900),
    })
    // 2026-11-29 在单据化分界（2026-12-07 上海）之前，旧口径 unsettled=0
    await db.saveOrder({
      id: randomUUID(),
      tenantId: TENANT_ID,
      orderNo: "SO-OLD-0001",
      customerId: customer.id,
      status: "paid",
      lines: [{ id: randomUUID(), skuId: sku.id, quantity: 1, unitPrice: cny(19900) }],
      total: cny(19900),
      createdAt: "2026-11-29T04:00:00.000Z",
    })
    const summary = await credit.getCustomerCreditSummary(customer.id)
    expect(summary.creditUsed.amount).toBe(0)
    expect(summary.receivableTotal.amount).toBe(0)
    expect(summary.orders).toEqual([])
    const order = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    expect(order.status).toBe("draft")
  })

  it("额度改 null 后不限（只改 creditLimit 也算改了一个字段）", async () => {
    const { db, sales, customers, credit } = makeEnv()
    const sku = await firstSku(db)
    const customer = await customers.createCustomer({
      code: "CUST-CR8",
      name: "改额客户",
      creditLimit: cny(19900),
    })
    await sales.createOrder({ customerId: customer.id, lines: [{ skuId: sku.id, quantity: 1 }] })
    await expect(
      sales.createOrder({ customerId: customer.id, lines: [{ skuId: sku.id, quantity: 1 }] }),
    ).rejects.toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED" })

    const updated = await customers.updateCustomer(customer.id, { creditLimit: null })
    expect(updated.creditLimit).toBeNull()
    const order = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: sku.id, quantity: 1 }],
    })
    expect(order.status).toBe("draft")
    const summary = await credit.getCustomerCreditSummary(customer.id)
    expect(summary.creditLimit).toBeNull()
    expect(summary.creditAvailable).toBeNull()
    expect(summary.overLimit).toBe(false)
  })
})

describe("账龄分桶", () => {
  it("边界 30/31/60/61/90/91 天分桶正确（上海自然日）", () => {
    const today = "2026-12-12"
    const cases: Array<[string, number, string]> = [
      ["2026-11-12T04:00:00.000Z", 30, "within30"],
      ["2026-11-11T04:00:00.000Z", 31, "days31to60"],
      ["2026-10-13T04:00:00.000Z", 60, "days31to60"],
      ["2026-10-12T04:00:00.000Z", 61, "days61to90"],
      ["2026-09-13T04:00:00.000Z", 90, "days61to90"],
      ["2026-09-12T04:00:00.000Z", 91, "over90"],
    ]
    for (const [createdAt, age, bucket] of cases) {
      expect(calcAgeDays(createdAt, today)).toBe(age)
      expect(agingBucket(age)).toBe(bucket)
    }
    // 上海午夜边界：UTC 16:30 已是上海次日 00:30（age 0），UTC 15:30 仍是上海当日 23:30（age 1）
    expect(calcAgeDays("2026-12-11T16:30:00.000Z", today)).toBe(0)
    expect(calcAgeDays("2026-12-11T15:30:00.000Z", today)).toBe(1)
    // CST 凌晨 01:00 下的单算当天（age 0），不按 UTC 日期多算一天
    expect(calcAgeDays("2026-12-22T01:00:00+08:00", "2026-12-22")).toBe(0)
    expect(agingBucket(0)).toBe("within30")
  })
})

describe("账龄汇总与信用汇总", () => {
  it("aging 汇总：总额/桶/oldestDays/overLimit/排序/过滤", async () => {
    const { db, customers, credit } = makeEnv()
    const a = await customers.createCustomer({
      code: "CUST-AG1",
      name: "超额客户",
      creditLimit: cny(10000),
    })
    await fakeOrder(db, a.id, "confirmed", 19900, 30)
    await fakeOrder(db, a.id, "confirmed", 29900, 45)
    // 61–90 / 90+ 桶用 confirmed 构造：paid/fulfilled 且无核销的单若在 2026-12-07 分界前
    // 会走旧单桥接 unsettled=0（见“分界前旧单”用例），分界后账龄至多 5 天，构造不出老账龄
    await fakeOrder(db, a.id, "confirmed", 10000, 75)
    await fakeOrder(db, a.id, "confirmed", 5000, 100)

    const b = await customers.createCustomer({ code: "CUST-AG2", name: "正常客户" })
    await fakeOrder(db, b.id, "confirmed", 19900, 10)

    // 无应收客户不列；只有草稿且未超额度的客户不列（草稿不进应收）
    await customers.createCustomer({ code: "CUST-AG3", name: "无应收客户" })
    const d = await customers.createCustomer({
      code: "CUST-AG4",
      name: "草稿客户",
      creditLimit: cny(100000),
    })
    await fakeOrder(db, d.id, "draft", 19900, 5)

    // 超额度但无应收（草稿占满）：仍列，receivableTotal=0
    const e = await customers.createCustomer({
      code: "CUST-AG5",
      name: "草稿超额客户",
      creditLimit: cny(10000),
    })
    await fakeOrder(db, e.id, "draft", 19900, 5)

    const page = await credit.listReceivableAging({ page: 1, pageSize: 20 })
    expect(page.total).toBe(3)
    expect(page.items.map((r) => r.customerCode)).toEqual(["CUST-AG1", "CUST-AG2", "CUST-AG5"])

    const rowA = page.items[0]!
    expect(rowA.receivableTotal.amount).toBe(64800)
    expect(rowA.creditUsed.amount).toBe(64800)
    expect(rowA.creditLimit).toEqual(cny(10000))
    expect(rowA.overLimit).toBe(true)
    expect(rowA.oldestDays).toBe(100)
    expect(rowA.orderCount).toBe(4)
    expect(rowA.buckets.within30.amount).toBe(19900)
    expect(rowA.buckets.days31to60.amount).toBe(29900)
    expect(rowA.buckets.days61to90.amount).toBe(10000)
    expect(rowA.buckets.over90.amount).toBe(5000)

    const rowB = page.items[1]!
    expect(rowB.overLimit).toBe(false)
    expect(rowB.creditLimit).toBeNull()
    expect(rowB.oldestDays).toBe(10)

    const rowE = page.items[2]!
    expect(rowE.receivableTotal.amount).toBe(0)
    expect(rowE.creditUsed.amount).toBe(19900)
    expect(rowE.overLimit).toBe(true)
    expect(rowE.orderCount).toBe(0)
    expect(rowE.oldestDays).toBe(0)
    expect(rowE.buckets.within30.amount).toBe(0)

    const page2 = await credit.listReceivableAging({ page: 2, pageSize: 2 })
    expect(page2.total).toBe(3)
    expect(page2.items.map((r) => r.customerCode)).toEqual(["CUST-AG5"])
  })

  it("credit-summary 明细与可用额度（含部分核销与草稿）", async () => {
    const { db, customers, credit } = makeEnv()
    const customer = await customers.createCustomer({
      code: "CUST-AG6",
      name: "明细客户",
      creditLimit: cny(100000),
    })
    const old = await fakeOrder(db, customer.id, "confirmed", 19900, 40)
    // 部分核销 ¥99：settled 9900，unsettled 10000
    await db.saveAllocation({
      id: randomUUID(),
      tenantId: TENANT_ID,
      docType: "receipt",
      docId: randomUUID(),
      orderId: old.id,
      amount: cny(9900),
      createdAt: new Date().toISOString(),
    })
    await fakeOrder(db, customer.id, "confirmed", 29900, 10)
    await fakeOrder(db, customer.id, "draft", 19900, 5)

    const summary = await credit.getCustomerCreditSummary(customer.id)
    expect(summary.creditUsed.amount).toBe(59800)
    expect(summary.receivableTotal.amount).toBe(39900)
    expect(summary.creditAvailable).toEqual(cny(40200))
    expect(summary.overLimit).toBe(false)
    expect(summary.oldestDays).toBe(40)
    expect(summary.buckets.within30.amount).toBe(29900)
    expect(summary.buckets.days31to60.amount).toBe(10000)
    expect(summary.buckets.days61to90.amount).toBe(0)
    expect(summary.buckets.over90.amount).toBe(0)

    // 明细按 ageDays 降序，含草稿（看清已用与应收差额）
    expect(summary.orders.map((o) => o.ageDays)).toEqual([40, 10, 5])
    expect(summary.orders[0]).toMatchObject({
      orderId: old.id,
      status: "confirmed",
      bucket: "days31to60",
    })
    expect(summary.orders[0]!.total.amount).toBe(19900)
    expect(summary.orders[0]!.settled.amount).toBe(9900)
    expect(summary.orders[0]!.unsettled.amount).toBe(10000)
    expect(summary.orders[2]!.status).toBe("draft")
    expect(summary.orders[2]!.bucket).toBe("within30")
  })

  it("credit-summary 客户不存在 404", async () => {
    const { credit } = makeEnv()
    await expect(
      credit.getCustomerCreditSummary("00000000-0000-4000-8000-000000000999"),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 })
  })
})
