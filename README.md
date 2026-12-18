# @erp/api

[![CI](https://github.com/toyako/erp-api/actions/workflows/ci.yml/badge.svg)](https://github.com/toyako/erp-api/actions/workflows/ci.yml)

> **ERP 平台四仓库之一**：[erp-contracts](https://github.com/toyako/erp-contracts)（公开，契约真源）· [erp-api](https://github.com/toyako/erp-api)（本仓，公开）· erp-admin（私有，[演示站](https://erp.yunzhiwu.xyz)）· erp-desktop（私有，[桌面演示](https://erp-desktop-renderer.vercel.app/)）
>
> 本地开发需四仓库并列存放；本仓通过 `file:../erp-contracts` 引用契约。

进销存 + 财务一体化的 ERP 后端：NestJS + Prisma + PostgreSQL（Supabase），部署在 Render。销售、采购、库存、收付款、审批、总账凭证一条链打通，业务单据确认后自动生成会计凭证。

**在线演示**：管理端 https://erp.yunzhiwu.xyz（账号 `admin` / `sales` / `viewer`，密码均为 `demo1234`）；API 健康检查 https://erp-api-01nu.onrender.com/api/health（Render 免费实例会休眠，首次请求可能要等几十秒唤醒）。

## 功能清单

- **进销存主链**：商品（SPU/SKU、分类、价格档）、多仓库与批次库存、销售订单（服务端定价、建单即占用库存）、采购订单与入库单、发货/拣货/送达、退货（RMA）、换货、调拨、盘点、发票。
- **报价单**：草稿 → 已发送 → 已确认/已失效，已确认一键转销售订单（幂等防重复转单）；报价不占库存、不产生应收。
- **收付款单据化**：收款单/付款单 + 核销记录。收款确认后订单才变待发货，部分收款只减未核销额；支持预收/预付与手动核销（一单拆多单、部分核销）；作废自动回退订单状态。
- **审批流**：采购单、销售订单、付款单可配金额门槛与最多 5 级顺序审批（每级指定角色和/或权限点），任一级驳回终止并记原因；待办中心有「待我审批」。
- **占用明细**：库存占用逐条记录（订单/行/SKU/批次/仓库/数量），建单可跨批跨仓分配，取消按记录逐条释放回原批原仓，履约按记录扣减。
- **客户信用与账龄**：客户可设信用额度（超额建单拦截并给出引导提示），应收账龄按 0–30 / 31–60 / 61–90 / 91 天以上分桶，可下钻未结清订单。
- **效期管理**：批次可填到期日，临期 30 天标记提醒；占用分配按 FEFO（先到期先出），过期批次不可占用；经营报表含客户销售排行、近 12 个月趋势、效期库存概览。
- **货位与仓库 3D 数据层**：批次可编货位（排/列/层，`ShelfPosition`，契约真源在 erp-contracts），采购入库行可指定货位、合并既有批次时为空才补不覆盖，`PATCH /inventory/lots/:id` 可改/清货位。管理端在此之上做 three.js 仓库 3D：搜索定位飞到货位、扫码上架（批次码+货架码配对落位）、拣货路径（占用明细蛇形排序画路线）、库存热力、效期预警分级、占用可视化、入库智能推荐空位。
- **总账凭证**：12 个科目目录；销售履约、收款确认、采购入库、付款确认、退货退款等业务在同一事务内自动生成已记账凭证（幂等键防重复），作废自动红冲；手工凭证走草稿 → 审核 → 记账，借贷不平衡拦截；科目余额表与明细账下钻。
- **权限矩阵**：60 个权限点（30 个 feature × 看/改），目录以 erp-contracts 为唯一真源；后端守卫校验，管理端按权限藏菜单、禁按钮，设置页可视化编辑矩阵。
- **其他**：JWT + bcrypt 真实登录、审计日志、Excel 导入、经营概览与报表下钻。

## 架构

严格四层单向依赖，领域层不出现框架与 ORM 引用：

| 目录 | 职责 | 允许依赖 |
|---|---|---|
| `src/domain/` | 状态机、定价、占用分配、凭证生成规则等纯领域逻辑，及端口接口（`ports.ts`） | 仅 `@erp/contracts`（类型与共享常量） |
| `src/application/` | 用例编排、事务边界、服务端定价（27 个 service） | domain + contracts |
| `src/infrastructure/` | 适配器实现：`PrismaDatabase` / `InMemoryDatabase` | domain 的端口接口 |
| `src/interface/http/` | 按域拆分的 9 个 Controller、Zod 校验管道、鉴权与权限守卫、审计拦截器、异常过滤器 | application |

- **DatabasePort 双适配器**：同一端口接口，生产走 Prisma + PostgreSQL，demo/测试走内存实现——355 个 vitest 测试跑在内存适配器上（另有 1 条 DatabasePort 契约测试在配置 DATABASE_URL 时对 Prisma 适配器跑同一组断言，本地无库时 skip），无需数据库；本地零配置启动也是 demo 模式。9 个域 Controller 共 126 条路由。
- **RESTful 约定**：状态流转一律 `PATCH /resources/:id` 带目标 status，零动作端点；创建 `POST` 集合，子资源嵌套集合，只读聚合 `GET`。非法状态迁移由领域层状态机拒绝。
- **金额与事务**：金额整数分、服务端定价（请求体不含金额）；库存占用、核销、凭证生成与单据状态变更在同一事务边界内，失败整体回滚。
- **契约同源**：入参校验与类型全部来自 [erp-contracts](https://github.com/toyako/erp-contracts) 的 Zod schema，前后端共用一份定义。
- 数据模型 `prisma/schema.prisma` 共 42 个 model；部署时执行 `prisma migrate`，禁用 `db push` / `synchronize`。

核心链路示例：

```
POST /api/auth/login                          # {username, password} → JWT
POST /api/sales/orders                        # 建单：服务端定价 + 跨批占用库存
PATCH /api/sales/orders/:id  {status: confirmed}
POST /api/finance/receipts                    # 登记收款单（草稿）
PATCH /api/finance/receipts/:id {status: confirmed}   # 确认收款：核销应收 + 自动生成凭证，订单变待发货
PATCH /api/sales/orders/:id  {status: fulfilled}      # 履约出库：扣库存 + 生成收入/成本凭证
```

## 本地跑起来

前置：Node 20+、pnpm；四仓库并列存放（至少 contracts 与 api 并列）。

```bash
# 在 erp-contracts 目录先构建一次（dist 已随仓提交，通常可跳过）
pnpm install && pnpm build

# 回到本仓
pnpm install
pnpm build
npm run start        # 默认 http://127.0.0.1:3000/api
```

默认 `DESKTOP_MODE=demo` + 内存数据库，**无需数据库、无需外网**，演示账号 `admin` / `sales` / `viewer`，密码 `demo1234`。

接真实 PostgreSQL：设置环境变量 `ERP_DB_ADAPTER=prisma` 与 `DATABASE_URL`（连接串），先 `pnpm exec prisma migrate deploy` 建表，`pnpm exec prisma db seed` 灌种子数据。

```bash
pnpm test                    # vitest，355 passed + 1 skipped（Prisma 契约测试需 DATABASE_URL）
node scripts/smoke-api.cjs   # 接口冒烟（需服务已启动）
```

## 仓库关系

```
erp-contracts（公开）── Zod 契约真源：实体/枚举/权限目录/科目目录，dist 随仓提交
      │  file:../erp-contracts
      ├── erp-api（本仓，公开）── NestJS 后端，Render 部署，Supabase PostgreSQL
      ├── erp-admin（私有）── Vue 3 + Element Plus 管理端，演示：https://erp.yunzhiwu.xyz
      └── erp-desktop（私有）── Electron 桌面端（demo/live 双模式），演示：https://erp-desktop-renderer.vercel.app/
```

管理端与桌面端为私有仓库，代码不公开，可通过上面的演示链接体验完整功能；后端与契约的全部实现都在这两个公开仓里。
