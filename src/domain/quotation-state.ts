import { QUOTATION_TRANSITIONS, type QuotationStatus } from '@erp/contracts';
import { canTransition } from './state-machine';
import { DomainError } from './ports';
import { TENANT_TIMEZONE, addDays, dayStartMsInTimezone, todayInTimezone } from './timezone';

export function assertQuotationTransition(from: QuotationStatus, to: QuotationStatus): void {
  if (!canTransition(QUOTATION_TRANSITIONS, from, to)) {
    throw new DomainError(
      'INVALID_STATE',
      `报价单状态 ${from} 不允许迁移到 ${to}`,
      409,
    );
  }
}

/** 建报价未填有效期时的默认有效天数 */
export const QUOTATION_DEFAULT_VALID_DAYS = 30;

/**
 * 默认有效期：租户时区（Asia/Shanghai）今天 +30 天的自然日日终
 * （23:59:59.999 CST 的 UTC ISO）。按自然日算而非创建时间 +30×24h，
 * 报价在到期日全天可转单，不在日中某个时刻突然过期；
 * 存储仍是 UTC ISO，与单据 createdAt 同口径（见 domain/timezone.ts）。
 */
export function defaultQuotationValidUntil(now: Date = new Date()): string {
  const expiryDate = addDays(todayInTimezone(TENANT_TIMEZONE, now), QUOTATION_DEFAULT_VALID_DAYS);
  return new Date(dayStartMsInTimezone(expiryDate) + 86400000 - 1).toISOString();
}

/**
 * 报价是否已过期：validUntil 为空（存量报价）视为不过期；
 * 非空且早于当前时刻才算过期，恰在到期时刻仍可转单。
 * 无法解析的存量值按不过期处理，不因脏数据误拦转单。
 */
export function isQuotationExpired(
  validUntil: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!validUntil) return false;
  const expiryMs = Date.parse(validUntil);
  return Number.isFinite(expiryMs) && expiryMs < now.getTime();
}

/**
 * 转单前过期拦截（演示口径：只拦转单，发送 / 确认不拦）：
 * 过期报价不可按旧价成交，引导重新报价或修改有效期。
 */
export function assertQuotationNotExpired(
  validUntil: string | null | undefined,
  now: Date = new Date(),
): void {
  if (isQuotationExpired(validUntil, now)) {
    throw new DomainError(
      'QUOTATION_EXPIRED',
      '报价已过期，请重新报价或修改有效期后再转单',
      409,
    );
  }
}
