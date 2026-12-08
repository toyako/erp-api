import { PAYMENT_VOUCHER_TRANSITIONS, type PaymentVoucherStatus } from '@erp/contracts';
import { canTransition } from './state-machine';
import { DomainError } from './ports';

export function assertPaymentVoucherTransition(from: PaymentVoucherStatus, to: PaymentVoucherStatus): void {
  if (!canTransition(PAYMENT_VOUCHER_TRANSITIONS, from, to)) {
    throw new DomainError(
      'INVALID_STATE',
      `付款单状态 ${from} 不允许迁移到 ${to}`,
      409,
    );
  }
}
