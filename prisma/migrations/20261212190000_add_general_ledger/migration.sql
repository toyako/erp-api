-- 总账凭证：业务事件（销售履约 / 收付款确认与核销 / 采购入库 / 退货 / 客户充值）
-- 在同一事务内自动生成已记账凭证，手工凭证 draft -> approved -> posted，记账后只能红冲。
-- 科目表为 contracts 只读常量（ACCOUNT_CATALOG），不落库；
-- 幂等键 (source_type, source_id, source_event) 由 service 层查重，
-- 手工 / 红冲凭证 source_event 为 NULL，故不建唯一约束。
-- 不做存量回填：迁移前业务单据无凭证，作废时按来源红冲找不到即跳过；
-- 余额表只计上线后已记账凭证。
CREATE TABLE "accounting_vouchers" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "voucher_no" TEXT NOT NULL,
    "voucher_date" DATE NOT NULL,
    "summary" TEXT NOT NULL,
    "source_type" TEXT NOT NULL,
    "source_id" TEXT,
    "source_no" TEXT,
    "source_event" TEXT,
    "status" TEXT NOT NULL,
    "total_debit" INTEGER NOT NULL,
    "total_credit" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "maker" TEXT NOT NULL,
    "approver" TEXT,
    "poster" TEXT,
    "reversal_of_id" TEXT,
    "reversed_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounting_vouchers_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "accounting_voucher_lines" (
    "id" TEXT NOT NULL,
    "voucher_id" TEXT NOT NULL,
    "account_code" TEXT NOT NULL,
    "account_name" TEXT NOT NULL,
    "debit" INTEGER NOT NULL,
    "credit" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "summary" TEXT,
    "sort" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "accounting_voucher_lines_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "accounting_vouchers_voucher_no_key" ON "accounting_vouchers"("voucher_no");

CREATE INDEX "accounting_vouchers_tenant_id_status_idx" ON "accounting_vouchers"("tenant_id", "status");

CREATE INDEX "accounting_vouchers_source_type_source_id_idx" ON "accounting_vouchers"("source_type", "source_id");

CREATE INDEX "accounting_voucher_lines_voucher_id_idx" ON "accounting_voucher_lines"("voucher_id");
