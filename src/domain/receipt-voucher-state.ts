import { RECEIPT_VOUCHER_TRANSITIONS, type ReceiptVoucherStatus } from '@erp/contracts';
import { canTransition } from './state-machine';
import { DomainError } from './ports';

export function assertReceiptVoucherTransition(from: ReceiptVoucherStatus, to: ReceiptVoucherStatus): void {
  if (!canTransition(RECEIPT_VOUCHER_TRANSITIONS, from, to)) {
    throw new DomainError(
      'INVALID_STATE',
      `收款单状态 ${from} 不允许迁移到 ${to}`,
      409,
    );
  }
}
