/**
 * 单租户演示的固定租户 id。放 domain 层：application / infrastructure /
 * interface 三层都要用它，定义在任何一个 service 里都会让其它层反向依赖
 * 那个 service（此前在 sales.service，25 个文件为拿常量 import 销售模块）。
 */
export const TENANT_ID = '00000000-0000-4000-8000-000000000001';
