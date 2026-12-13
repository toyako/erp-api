import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { InvoiceService } from "../src/application/invoice.service"
import { RmaService } from "../src/application/rma.service"
import { SalesService } from "../src/application/sales.service"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"
import { paidOrder } from "./finance-helpers"

function makeServices() {
  const db = new InMemoryDatabase()
  return {
    db,
    sales: new SalesService(db),
    invoice: new InvoiceService(db),
  }
}

async function firstSku(db: InMemoryDatabase) {
  const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[0]
  if (!sku) throw new Error("演示数据缺少 SKU")
  return sku
}

async function makeCustomer(db: InMemoryDatabase, name: string) {
  const customer = {
    id: randomUUID(),
    tenantId: "00000000-0000-4000-8000-000000000001",
    code: `CUST-${name}`,
    name,
    phone: null,
    level: "regular" as const,
    enabled: true,
    totalSpent: { amount: 0, currency: "CNY" },
    balance: { amount: 0, currency: "CNY" },
    creditLimit: null,
    createdAt: new Date().toISOString(),
  }
  await db.saveCustomer(customer)
  return customer
}

describe("InvoiceService", () => {
  it("建单成功：类型默认普票、抬头默认散客、单号 INV- 开头、状态 draft", async () => {
    const { db, sales, invoice } = makeServices()
    const sku = await firstSku(db)
    const order = await paidOrder(db, sales, sku.id, 1)

    const created = await invoice.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: "CNY" } })
    expect(created.status).toBe("draft")
    expect(created.invoiceNo.startsWith("INV-")).toBe(true)
    expect(created.orderNo).toBe(order.orderNo)
    expect(created.customerId).toBeNull()
    expect(created.amount).toEqual({ amount: 19900, currency: "CNY" })
    expect(created.type).toBe("vat_normal")
    expect(created.title).toBe("散客")
    expect(created.issuedAt).toBeNull()
  })

  it("抬头默认订单客户名；建单时可指定类型与抬头", async () => {
    const { db, sales, invoice } = makeServices()
    const sku = await firstSku(db)
    const customer = await makeCustomer(db, "华东贸易有限公司")
    const order = await paidOrder(db, sales, sku.id, 1, customer.id)

    const created = await invoice.createInvoice({
      orderId: order.id,
      amount: { amount: 19900, currency: "CNY" },
      type: "vat_special",
      title: "华东贸易有限公司（专票）",
    })
    expect(created.title).toBe("华东贸易有限公司（专票）")
    expect(created.type).toBe("vat_special")
    expect(created.customerId).toBe(customer.id)

    const order2 = await paidOrder(db, sales, sku.id, 1, customer.id)
    const created2 = await invoice.createInvoice({ orderId: order2.id, amount: { amount: 19900, currency: "CNY" } })
    expect(created2.title).toBe("华东贸易有限公司")
  })

  it("建单校验：订单不存在 404；草稿/已确认订单 409；币种不一致 400；金额超剩余可开额度 409", async () => {
    const { db, sales, invoice } = makeServices()
    const sku = await firstSku(db)

    await expect(
      invoice.createInvoice({ orderId: "00000000-0000-4000-8000-000000000000", amount: { amount: 100, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 })

    const draft = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await expect(
      invoice.createInvoice({ orderId: draft.id, amount: { amount: 100, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "INVALID_STATE", status: 409 })
    await sales.confirmOrder(draft.id)
    await expect(
      invoice.createInvoice({ orderId: draft.id, amount: { amount: 100, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "INVALID_STATE", status: 409 })

    const paid = await paidOrder(db, sales, sku.id, 1)
    await expect(
      invoice.createInvoice({ orderId: paid.id, amount: { amount: 100, currency: "USD" } }),
    ).rejects.toMatchObject({ code: "INVALID_STATE", status: 400 })
    await expect(
      invoice.createInvoice({ orderId: paid.id, amount: { amount: 19901, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "INVOICE_AMOUNT_EXCEEDED", status: 409 })
  })

  it("一单可多张：累计不超过订单总额；作废/取消释放额度", async () => {
    const { db, sales, invoice } = makeServices()
    const sku = await firstSku(db)
    const order = await paidOrder(db, sales, sku.id, 2)

    const first = await invoice.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: "CNY" } })
    const second = await invoice.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: "CNY" } })
    expect(second.status).toBe("draft")
    await expect(
      invoice.createInvoice({ orderId: order.id, amount: { amount: 1, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "INVOICE_AMOUNT_EXCEEDED", status: 409 })

    // 作废只针对已开票的单：先开票再作废，额度释放
    await invoice.issueInvoice(first.id)
    await invoice.voidInvoice(first.id)
    const third = await invoice.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: "CNY" } })
    expect(third.status).toBe("draft")
    await expect(
      invoice.createInvoice({ orderId: order.id, amount: { amount: 1, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "INVOICE_AMOUNT_EXCEEDED", status: 409 })

    await invoice.cancelInvoice(second.id)
    const fourth = await invoice.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: "CNY" } })
    expect(fourth.status).toBe("draft")
  })

  it("可开票额扣退货退款：订单 ¥398 退货退款 ¥199 后只能再开 ¥199，超额报 INVOICE_AMOUNT_EXCEEDED 并写清剩余", async () => {
    const { db, sales, invoice } = makeServices()
    const rma = new RmaService(db)
    const sku = await firstSku(db)
    const order = await paidOrder(db, sales, sku.id, 2)
    await sales.fulfillOrder(order.id)
    const created = await rma.createRma({ orderId: order.id, skuId: sku.id, quantity: 1, reason: "质量问题" })
    await rma.approveRma(created.id)
    await rma.receiveRma(created.id)
    await rma.refundRma(created.id)

    await expect(
      invoice.createInvoice({ orderId: order.id, amount: { amount: 19901, currency: "CNY" } }),
    ).rejects.toMatchObject({
      code: "INVOICE_AMOUNT_EXCEEDED",
      status: 409,
      message: expect.stringContaining("可开剩余 ¥199.00"),
    })
    const ok = await invoice.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: "CNY" } })
    expect(ok.status).toBe("draft")
    // 已开满扣除退款后的额度，再开 1 分也超额，剩余为 0
    await expect(
      invoice.createInvoice({ orderId: order.id, amount: { amount: 1, currency: "CNY" } }),
    ).rejects.toMatchObject({
      code: "INVOICE_AMOUNT_EXCEEDED",
      status: 409,
      message: expect.stringContaining("可开剩余 ¥0.00"),
    })
  })

  it("状态机：draft→issued 记 issuedAt；issued→voided；draft→cancelled；非法流转 409", async () => {
    const { db, sales, invoice } = makeServices()
    const sku = await firstSku(db)
    const order = await paidOrder(db, sales, sku.id, 1)
    const created = await invoice.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: "CNY" } })

    await expect(invoice.voidInvoice(created.id)).rejects.toMatchObject({ code: "INVALID_STATE", status: 409 })

    const issued = await invoice.issueInvoice(created.id)
    expect(issued.status).toBe("issued")
    expect(issued.issuedAt).not.toBeNull()
    await expect(invoice.cancelInvoice(created.id)).rejects.toMatchObject({ code: "INVALID_STATE", status: 409 })
    await expect(invoice.issueInvoice(created.id)).rejects.toMatchObject({ code: "INVALID_STATE", status: 409 })

    const voided = await invoice.voidInvoice(created.id)
    expect(voided.status).toBe("voided")
    await expect(invoice.issueInvoice(created.id)).rejects.toMatchObject({ code: "INVALID_STATE", status: 409 })

    const order2 = await paidOrder(db, sales, sku.id, 1)
    const created2 = await invoice.createInvoice({ orderId: order2.id, amount: { amount: 19900, currency: "CNY" } })
    const cancelled = await invoice.cancelInvoice(created2.id)
    expect(cancelled.status).toBe("cancelled")
  })
})
