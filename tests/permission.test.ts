import { ExecutionContext } from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import "reflect-metadata"
import { describe, expect, it } from "vitest"
import { PERMISSION_FEATURES, PERMISSION_KEYS, PermissionKeySchema } from "@erp/contracts"
import { IamService } from "../src/application/iam.service"
import {
  DEFAULT_ROLE_PERMISSIONS,
  PermissionService,
  expandPermissions,
} from "../src/application/permission.service"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"
import { AuthGuard, PERMISSION_KEY } from "../src/interface/http/auth.guard"

function makeEnv() {
  const db = new InMemoryDatabase()
  const iam = new IamService(db)
  const permissions = new PermissionService(db)
  const guard = new AuthGuard(new Reflector(), iam, permissions)
  return { db, iam, permissions, guard }
}

class GuardedController {
  guarded() {}
}

function fakeContext(handler: (...args: unknown[]) => unknown, req: Record<string, unknown>): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => GuardedController,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext
}

function req(method: string, path: string, authorization?: string) {
  return { method, path, headers: authorization ? { authorization } : {} }
}

/** 模拟 @RequirePermission(...keys)：手工挂元数据，与装饰器等价 */
function permHandler(...keys: string[]) {
  const handler = () => {}
  Reflect.defineMetadata(PERMISSION_KEY, keys, handler)
  return handler
}

describe("权限目录（contracts 为唯一真源）", () => {
  it("28 个 feature × 看/改两档 = 56 个 key，全部过 zod 校验", () => {
    expect(PERMISSION_FEATURES.length).toBe(28)
    expect(PERMISSION_KEYS.length).toBe(56)
    expect(new Set(PERMISSION_FEATURES.map((f) => f.feature)).size).toBe(28)
    for (const key of PERMISSION_KEYS) {
      expect(PermissionKeySchema.safeParse(key).success).toBe(true)
    }
    expect(PermissionKeySchema.safeParse("sales.orders:delete").success).toBe(false)
  })

  it("feature 与路由/菜单对应：每个 feature 都有 route 与分组", () => {
    for (const f of PERMISSION_FEATURES) {
      expect(f.route.startsWith("/erp/")).toBe(true)
      expect(f.group.length).toBeGreaterThan(0)
      expect(f.label.length).toBeGreaterThan(0)
    }
  })
})

describe("默认口径（DB 无行时走代码默认）", () => {
  it("admin 全部 56 个；sales 看 26 改 25；readonly 只看 26 改 0", () => {
    expect(DEFAULT_ROLE_PERMISSIONS.admin.length).toBe(56)
    const salesView = DEFAULT_ROLE_PERMISSIONS.sales.filter((k) => k.endsWith(":view"))
    const salesEdit = DEFAULT_ROLE_PERMISSIONS.sales.filter((k) => k.endsWith(":edit"))
    expect(salesView.length).toBe(26)
    expect(salesEdit.length).toBe(25)
    const readonlyView = DEFAULT_ROLE_PERMISSIONS.readonly.filter((k) => k.endsWith(":view"))
    const readonlyEdit = DEFAULT_ROLE_PERMISSIONS.readonly.filter((k) => k.endsWith(":edit"))
    expect(readonlyView.length).toBe(26)
    expect(readonlyEdit.length).toBe(0)
  })

  it("sales 能改销售单、不能看用户管理、不能改审批规则；readonly 看不到用户管理", () => {
    const sales = DEFAULT_ROLE_PERMISSIONS.sales
    expect(sales).toContain("sales.orders:edit")
    expect(sales).not.toContain("system.users:view")
    expect(sales).not.toContain("system.users:edit")
    expect(sales).not.toContain("system.approval-rules:edit")
    expect(sales).toContain("system.approval-rules:view")
    expect(sales).toContain("sales.quotations:view")
    expect(sales).toContain("sales.quotations:edit")
    expect(sales).toContain("finance.receipts:view")
    expect(sales).toContain("finance.receipts:edit")
    expect(sales).toContain("finance.payments:view")
    expect(sales).toContain("finance.payments:edit")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).toContain("finance.receipts:view")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).not.toContain("finance.receipts:edit")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).toContain("finance.payments:view")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).toContain("sales.quotations:view")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).not.toContain("sales.quotations:edit")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).not.toContain("system.users:view")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).toContain("sales.orders:view")
    expect(sales).toContain("workbench.approvals:view")
    expect(sales).toContain("workbench.approvals:edit")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).toContain("workbench.approvals:view")
    expect(DEFAULT_ROLE_PERMISSIONS.readonly).not.toContain("workbench.approvals:edit")
  })

  it("edit 蕴含 view：展开后自动带上 view，未知 key 丢掉", () => {
    expect(expandPermissions(["sales.orders:edit"])).toEqual(
      expect.arrayContaining(["sales.orders:edit", "sales.orders:view"]),
    )
    expect(expandPermissions(["nope:view", "sales.orders:view"])).toEqual(["sales.orders:view"])
  })

  it("未改过时 getRolePermissions 返回默认并标 isDefault", async () => {
    const { permissions } = makeEnv()
    const sales = await permissions.getRolePermissions("sales")
    expect(sales.isDefault).toBe(true)
    expect(sales.permissions.length).toBe(51)
    const readonly = await permissions.getRolePermissions("readonly")
    expect(readonly.isDefault).toBe(true)
    expect(readonly.permissions.length).toBe(26)
    const admin = await permissions.getRolePermissions("admin")
    expect(admin.isDefault).toBe(true)
    expect(admin.permissions.length).toBe(56)
  })
})

describe("DB 优先：改了就落库、立即生效", () => {
  it("PUT 全量替换：只留 sales.orders:view，其余 55 个全收回；再 PUT 空数组全部收回", async () => {
    const { permissions } = makeEnv()
    const saved = await permissions.saveRolePermissions("sales", ["sales.orders:view"])
    expect(saved.isDefault).toBe(false)
    expect(saved.permissions).toEqual(["sales.orders:view"])
    expect(await permissions.resolveRolePermissions("sales")).toEqual(["sales.orders:view"])

    await permissions.saveRolePermissions("sales", [])
    expect(await permissions.resolveRolePermissions("sales")).toEqual([])
    const after = await permissions.getRolePermissions("sales")
    expect(after.isDefault).toBe(false)
  })

  it("PUT 时勾改自动带上看", async () => {
    const { permissions } = makeEnv()
    const saved = await permissions.saveRolePermissions("sales", ["sales.orders:edit"])
    expect(saved.permissions).toEqual(expect.arrayContaining(["sales.orders:edit", "sales.orders:view"]))
  })

  it("admin 不可改：PUT 角色 admin 报 400", async () => {
    const { permissions } = makeEnv()
    await expect(permissions.saveRolePermissions("admin", [])).rejects.toMatchObject({
      code: "INVALID_STATE",
      status: 400,
    })
  })

  it("多角色并集：sales + readonly 取并集，admin 在列即全部", async () => {
    const { permissions } = makeEnv()
    const both = await permissions.resolvePermissions(["sales", "readonly"])
    expect(both.length).toBe(51)
    expect(await permissions.resolvePermissions(["readonly", "admin"])).toHaveLength(56)
  })
})

describe("守卫按权限放行（带 @RequirePermission 的接口）", () => {
  it("sales 能调有 sales.orders:view 的接口，viewer 能看不能改", async () => {
    const { iam, guard } = makeEnv()
    const { accessToken: salesToken } = await iam.login({ username: "sales", password: "demo1234" })
    const { accessToken: viewerToken } = await iam.login({ username: "viewer", password: "demo1234" })
    const viewCtx = (token: string) =>
      fakeContext(permHandler("sales.orders:view"), req("GET", "/api/sales/orders", `Bearer ${token}`))
    await expect(guard.canActivate(viewCtx(salesToken))).resolves.toBe(true)
    await expect(guard.canActivate(viewCtx(viewerToken))).resolves.toBe(true)

    const editCtx = (token: string) =>
      fakeContext(permHandler("sales.orders:edit"), req("POST", "/api/sales/orders", `Bearer ${token}`))
    await expect(guard.canActivate(editCtx(salesToken))).resolves.toBe(true)
    await expect(guard.canActivate(editCtx(viewerToken))).rejects.toMatchObject({
      code: "FORBIDDEN",
      status: 403,
    })
  })

  it("sales 默认没有 system.users:view；空数组标注 = 任意登录账号可调", async () => {
    const { iam, guard } = makeEnv()
    const { accessToken: salesToken } = await iam.login({ username: "sales", password: "demo1234" })
    const { accessToken: viewerToken } = await iam.login({ username: "viewer", password: "demo1234" })
    const usersCtx = (token: string) =>
      fakeContext(permHandler("system.users:view"), req("GET", "/api/iam/principals", `Bearer ${token}`))
    await expect(guard.canActivate(usersCtx(salesToken))).rejects.toMatchObject({
      code: "FORBIDDEN",
      status: 403,
    })
    const meCtx = (token: string) =>
      fakeContext(permHandler(), req("GET", "/api/iam/me/permissions", `Bearer ${token}`))
    await expect(guard.canActivate(meCtx(salesToken))).resolves.toBe(true)
    await expect(guard.canActivate(meCtx(viewerToken))).resolves.toBe(true)
  })

  it("admin 改了权限立即生效：收回 sales.orders:view 后 sales 再调就 403", async () => {
    const { iam, permissions, guard } = makeEnv()
    const { accessToken } = await iam.login({ username: "sales", password: "demo1234" })
    const bearer = `Bearer ${accessToken}`
    const ctx = () =>
      fakeContext(permHandler("sales.orders:view"), req("GET", "/api/sales/orders", bearer))
    await expect(guard.canActivate(ctx())).resolves.toBe(true)
    await permissions.saveRolePermissions("sales", [])
    await expect(guard.canActivate(ctx())).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 })
  })
})
