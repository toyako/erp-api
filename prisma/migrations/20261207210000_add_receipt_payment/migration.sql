-- 收付款单据化：收款单 / 付款单 / 核销记录。
-- 收款单一张可多次核销，累计不超过单据金额；确认时自动核销到挂单订单，
-- 满额把销售订单推到 paid；作废删核销、余额方式还回客户余额。
-- 付款单镜像收款单（无余额方式）；采购订单没有已付款状态，只算核销额。
-- 历史数据不回填：单据化之前已付款/已入库的旧单没有单据与核销记录，
-- 财务聚合对无核销的旧单走桥接口径（见 DashboardService 注释）。
CREATE TABLE "receipt_vouchers" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "receipt_no" TEXT NOT NULL,
    "customer_id" TEXT,
    "order_id" TEXT,
    "amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "method" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "remark" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMP(3),

    CONSTRAINT "receipt_vouchers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "receipt_vouchers_receipt_no_key" ON "receipt_vouchers"("receipt_no");
CREATE INDEX "receipt_vouchers_tenant_id_status_idx" ON "receipt_vouchers"("tenant_id", "status");

CREATE TABLE "payment_vouchers" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "payment_no" TEXT NOT NULL,
    "supplier_id" TEXT,
    "purchase_order_id" TEXT,
    "amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "method" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "remark" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMP(3),

    CONSTRAINT "payment_vouchers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payment_vouchers_payment_no_key" ON "payment_vouchers"("payment_no");
CREATE INDEX "payment_vouchers_tenant_id_status_idx" ON "payment_vouchers"("tenant_id", "status");

CREATE TABLE "allocations" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "doc_type" TEXT NOT NULL,
    "doc_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "allocations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "allocations_doc_id_idx" ON "allocations"("doc_id");
CREATE INDEX "allocations_order_id_idx" ON "allocations"("order_id");
