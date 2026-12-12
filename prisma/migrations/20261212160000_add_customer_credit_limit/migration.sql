-- 客户信用额度：credit_limit_amount 可空 = 不限额（存量客户回填 null，行为不变），
-- 0 = 零额度冻结。已用额度不落库，由订单未核销金额实时聚合（见 domain/credit.ts）。
ALTER TABLE "customers" ADD COLUMN "credit_limit_amount" INTEGER;
ALTER TABLE "customers" ADD COLUMN "credit_limit_currency" TEXT NOT NULL DEFAULT 'CNY';
