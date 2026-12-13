import { randomUUID } from 'node:crypto';
import {
  ACCOUNT_CATALOG,
  type Account,
  type AccountBalanceReport,
  type AccountBalanceRow,
  type AccountLedgerRow,
  type AccountingVoucher,
  type Money,
  type VoucherLine,
} from '@erp/contracts';
import { DomainError } from './ports';

/**
 * 总账纯函数：科目查找、分录行构造（同科目借贷净额合并）、借贷平衡校验、
 * 科目余额表与明细账聚合。金额一律分（整数），不做浮点运算。
 * 余额表 / 明细账只计已记账（posted）凭证，草稿 / 已审核 / 已作废不进账；
 * 红冲凭证本身是 posted，与原凭证一正一反自然净额归零，不做特殊处理。
 */

/** 分录输入（金额为分）：借贷可同时带值，构造时按科目净额合并成恰一侧 */
export type VoucherLineInput = {
  accountCode: string;
  debit: number;
  credit: number;
  summary?: string;
};

/** 按编码查科目（科目表唯一真源在 contracts）；不存在返回 undefined，由调用方决定报错口径 */
export function findAccount(code: string): Account | undefined {
  return ACCOUNT_CATALOG.find((a) => a.code === code);
}

function money(amount: number, currency = 'CNY'): Money {
  return { amount, currency };
}

/**
 * 构造分录行：同科目多行先借贷相抵净额合并（如余额收款借预收全额、
 * 贷预收未核销部分，净额只剩已核销部分借预收），净额为 0 的科目整行剔除，
 * 金额为 0 的输入行同样剔除；行序按科目首次出现顺序，摘要取该科目首个非空值。
 * 科目不存在抛 400（手工凭证填错科目 / 自动分录写错编码都应整单回滚）。
 */
export function buildVoucherLines(inputs: VoucherLineInput[], currency = 'CNY'): VoucherLine[] {
  const order: string[] = [];
  const netByCode = new Map<string, number>();
  const summaryByCode = new Map<string, string>();
  for (const input of inputs) {
    if (!findAccount(input.accountCode)) {
      throw new DomainError('INVALID_STATE', `科目 ${input.accountCode} 不存在`, 400);
    }
    if (!netByCode.has(input.accountCode)) {
      order.push(input.accountCode);
      netByCode.set(input.accountCode, 0);
    }
    netByCode.set(
      input.accountCode,
      (netByCode.get(input.accountCode) ?? 0) + input.debit - input.credit,
    );
    if (input.summary && !summaryByCode.has(input.accountCode)) {
      summaryByCode.set(input.accountCode, input.summary);
    }
  }
  const lines: VoucherLine[] = [];
  for (const code of order) {
    const net = netByCode.get(code) ?? 0;
    if (net === 0) continue;
    const account = findAccount(code) as Account;
    const summary = summaryByCode.get(code);
    lines.push({
      id: randomUUID(),
      accountCode: code,
      accountName: account.name,
      debit: money(net > 0 ? net : 0, currency),
      credit: money(net < 0 ? -net : 0, currency),
      ...(summary ? { summary } : {}),
    });
  }
  return lines;
}

/** 借贷合计（分） */
export function voucherTotals(lines: VoucherLine[]): { totalDebit: number; totalCredit: number } {
  return {
    totalDebit: lines.reduce((sum, l) => sum + l.debit.amount, 0),
    totalCredit: lines.reduce((sum, l) => sum + l.credit.amount, 0),
  };
}

/** 借贷平衡校验：合计相等且大于 0，否则 409（凭证不平衡不许记账、自动凭证整单回滚） */
export function assertBalanced(lines: VoucherLine[]): void {
  const { totalDebit, totalCredit } = voucherTotals(lines);
  if (totalDebit !== totalCredit || totalDebit <= 0) {
    throw new DomainError(
      'INVALID_STATE',
      `凭证借贷不平衡（借方 ¥${(totalDebit / 100).toFixed(2)}，贷方 ¥${(totalCredit / 100).toFixed(2)}）`,
      409,
    );
  }
}

/** 期间参数校验：'all' 或 YYYY-MM，非法 400；缺省由调用方填 'all' */
export function assertValidPeriod(period: string): void {
  if (period !== 'all' && !/^\d{4}-\d{2}$/.test(period)) {
    throw new DomainError('INVALID_STATE', `期间 ${period} 不合法，须为 all 或 YYYY-MM`, 400);
  }
}

/** 凭证日期是否在本期内：'all' 全部算本期；'YYYY-MM' 按 voucherDate 前缀切分 */
function inPeriod(voucherDate: string, period: string): boolean {
  return period === 'all' || voucherDate.startsWith(period);
}

/** 凭证日期是否在期初之前：'all' 无期初；'YYYY-MM' 为该月 1 日之前（字符串比较即可） */
function beforePeriod(voucherDate: string, period: string): boolean {
  return period !== 'all' && voucherDate < `${period}-01`;
}

/** 净额（借正贷负）落借 / 贷列：正数落借方、负数落贷方、零两侧皆 0 */
function splitBalance(net: number): { debit: Money; credit: Money } {
  return {
    debit: money(net > 0 ? net : 0),
    credit: money(net < 0 ? -net : 0),
  };
}

/**
 * 科目余额表聚合：12 个科目全列（无发生额也列 0 行，前端不用补行）。
 * 期初 = 期前已记账净额；本期 = 期内借 / 贷发生毛额；期末 = 期初净额 + 本期净发生，
 * 按净额正负落借 / 贷列（与科目方向一致时落方向侧，透支 / 超收时落反侧）。
 * balanced = 本期借方发生合计 = 贷方发生合计（每张凭证借贷平衡则恒成立，仍如实计算）。
 */
export function buildAccountBalances(
  vouchers: AccountingVoucher[],
  period: string,
): AccountBalanceReport {
  assertValidPeriod(period);
  const posted = vouchers.filter((v) => v.status === 'posted');
  let totalPeriodDebit = 0;
  let totalPeriodCredit = 0;
  const rows: AccountBalanceRow[] = ACCOUNT_CATALOG.map((account) => {
    let openingNet = 0;
    let periodDebit = 0;
    let periodCredit = 0;
    for (const voucher of posted) {
      const opening = beforePeriod(voucher.voucherDate, period);
      const current = inPeriod(voucher.voucherDate, period);
      if (!opening && !current) continue;
      for (const line of voucher.lines) {
        if (line.accountCode !== account.code) continue;
        if (opening) openingNet += line.debit.amount - line.credit.amount;
        else {
          periodDebit += line.debit.amount;
          periodCredit += line.credit.amount;
        }
      }
    }
    totalPeriodDebit += periodDebit;
    totalPeriodCredit += periodCredit;
    const opening = splitBalance(openingNet);
    const closing = splitBalance(openingNet + periodDebit - periodCredit);
    return {
      accountCode: account.code,
      accountName: account.name,
      category: account.category,
      direction: account.direction,
      openingDebit: opening.debit,
      openingCredit: opening.credit,
      periodDebit: money(periodDebit),
      periodCredit: money(periodCredit),
      closingDebit: closing.debit,
      closingCredit: closing.credit,
    };
  });
  return {
    period,
    rows,
    totalPeriodDebit: money(totalPeriodDebit),
    totalPeriodCredit: money(totalPeriodCredit),
    balanced: totalPeriodDebit === totalPeriodCredit,
  };
}

/**
 * 科目明细账行：只列本期已记账分录，按 voucherDate、createdAt 升序
 * （凭证号 / id 兜底次序，保证确定排序），余额从期初净额起逐笔滚动。
 * 不含期初行：期初余额由首行滚动起点体现，行外不单独返回。
 */
export function buildAccountLedger(
  vouchers: AccountingVoucher[],
  accountCode: string,
  period: string,
): AccountLedgerRow[] {
  assertValidPeriod(period);
  const posted = vouchers.filter((v) => v.status === 'posted');
  let balanceNet = 0;
  for (const voucher of posted) {
    if (!beforePeriod(voucher.voucherDate, period)) continue;
    for (const line of voucher.lines) {
      if (line.accountCode === accountCode) balanceNet += line.debit.amount - line.credit.amount;
    }
  }
  const entries: { voucher: AccountingVoucher; line: VoucherLine }[] = [];
  for (const voucher of posted) {
    if (!inPeriod(voucher.voucherDate, period)) continue;
    for (const line of voucher.lines) {
      if (line.accountCode === accountCode) entries.push({ voucher, line });
    }
  }
  entries.sort(
    (a, b) =>
      a.voucher.voucherDate.localeCompare(b.voucher.voucherDate) ||
      a.voucher.createdAt.localeCompare(b.voucher.createdAt) ||
      a.voucher.voucherNo.localeCompare(b.voucher.voucherNo) ||
      a.line.id.localeCompare(b.line.id),
  );
  return entries.map(({ voucher, line }) => {
    balanceNet += line.debit.amount - line.credit.amount;
    const balance = splitBalance(balanceNet);
    return {
      voucherId: voucher.id,
      voucherNo: voucher.voucherNo,
      voucherDate: voucher.voucherDate,
      summary: line.summary ?? voucher.summary,
      sourceType: voucher.sourceType,
      sourceNo: voucher.sourceNo,
      debit: { ...line.debit },
      credit: { ...line.credit },
      balanceDebit: balance.debit,
      balanceCredit: balance.credit,
    };
  });
}
