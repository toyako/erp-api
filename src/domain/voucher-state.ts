import { VOUCHER_TRANSITIONS, type VoucherStatus } from '@erp/contracts';
import { canTransition } from './state-machine';
import { DomainError } from './ports';

/** 会计凭证状态机：draft -> approved -> posted；draft / approved -> voided；posted 只能红冲 */
export function assertVoucherTransition(from: VoucherStatus, to: VoucherStatus): void {
  if (!canTransition(VOUCHER_TRANSITIONS, from, to)) {
    throw new DomainError(
      'INVALID_STATE',
      `会计凭证状态 ${from} 不允许迁移到 ${to}`,
      409,
    );
  }
}
