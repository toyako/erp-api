import { QUOTATION_TRANSITIONS, type QuotationStatus } from '@erp/contracts';
import { canTransition } from './state-machine';
import { DomainError } from './ports';

export function assertQuotationTransition(from: QuotationStatus, to: QuotationStatus): void {
  if (!canTransition(QUOTATION_TRANSITIONS, from, to)) {
    throw new DomainError(
      'INVALID_STATE',
      `报价单状态 ${from} 不允许迁移到 ${to}`,
      409,
    );
  }
}
