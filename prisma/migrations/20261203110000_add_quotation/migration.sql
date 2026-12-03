-- 报价单与报价行（建议 2：报价→订单链路）：报价不占库存、不产生应收；
-- 转单时复用销售订单建单逻辑，建单与报价置确认在同一事务内完成。
-- converted_order_id 为空 = 未转过单，转单幂等靠它判定。
CREATE TABLE "quotations" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "quotation_no" TEXT NOT NULL,
    "customer_id" TEXT,
    "status" TEXT NOT NULL,
    "converted_order_id" TEXT,
    "amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quotations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "quotations_quotation_no_key" ON "quotations"("quotation_no");
CREATE INDEX "quotations_tenant_id_status_idx" ON "quotations"("tenant_id", "status");

CREATE TABLE "quotation_lines" (
    "id" TEXT NOT NULL,
    "quotation_id" TEXT NOT NULL,
    "sku_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,

    CONSTRAINT "quotation_lines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "quotation_lines_quotation_id_idx" ON "quotation_lines"("quotation_id");
