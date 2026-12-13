import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  PERMISSION_FEATURES,
  PERMISSION_KEYS,
  type PermissionKey,
  type Role,
  type RolePermission,
} from '@erp/contracts';
import { DatabasePort, DomainError } from '../domain/ports';
import { TENANT_ID } from '../domain/tenant';

const ALL_KEYS = [...PERMISSION_KEYS] as PermissionKey[];
const VIEW_KEYS = PERMISSION_FEATURES.map((f) => `${f.feature}:view` as PermissionKey);
const EDIT_KEYS = PERMISSION_FEATURES.map((f) => `${f.feature}:edit` as PermissionKey);

/**
 * 代码默认权限（DB 里某角色一行都没有时生效；不靠种子数据）。
 * 与旧角色矩阵同口径：
 * - admin：全部；
 * - sales：除用户管理与权限矩阵的“看”、用户管理 / 审批规则 / 权限矩阵的“改”外其余放行；
 * - readonly：除用户管理与权限矩阵外全部只看。
 * 注意：readonly 旧矩阵能 GET /iam/*，新口径收紧为看不到用户管理与权限矩阵（纯管理功能仅 admin 可见）；
 * 业务只读本身不变。
 */
export const DEFAULT_ROLE_PERMISSIONS: Record<Role, PermissionKey[]> = {
  admin: [...ALL_KEYS],
  sales: [
    ...VIEW_KEYS.filter((k) => k !== 'system.users:view' && k !== 'system.permissions:view'),
    ...EDIT_KEYS.filter(
      (k) => k !== 'system.users:edit' && k !== 'system.approval-rules:edit' && k !== 'system.permissions:edit',
    ),
  ],
  readonly: [...VIEW_KEYS.filter((k) => k !== 'system.users:view' && k !== 'system.permissions:view')],
};

/** edit 蕴含 view：把已授的 :edit 展开成 :view + :edit，返回去重后的生效集合（非目录 key 直接丢掉） */
export function expandPermissions(keys: Iterable<string>): PermissionKey[] {
  const out = new Set<PermissionKey>();
  const known = new Set<string>(ALL_KEYS);
  for (const key of keys) {
    if (!known.has(key)) continue;
    out.add(key as PermissionKey);
    if (key.endsWith(':edit')) {
      const view = key.replace(/:edit$/, ':view') as PermissionKey;
      if (known.has(view)) out.add(view);
    }
  }
  return [...out];
}

@Injectable()
export class PermissionService {
  constructor(private readonly db: DatabasePort) {}

  /** 某角色的生效权限：DB 有行以 DB 为准（一行都没有才走代码默认）；admin 恒为全部 */
  async resolveRolePermissions(role: Role): Promise<PermissionKey[]> {
    if (role === 'admin') return [...ALL_KEYS];
    const rows = await this.db.listRolePermissions(role);
    if (rows.length === 0) return [...DEFAULT_ROLE_PERMISSIONS[role]];
    return expandPermissions(rows.filter((r) => r.granted).map((r) => r.permission));
  }

  /** 多角色并集（一个账号可挂多个角色）；admin 在列即全部 */
  async resolvePermissions(roles: Role[]): Promise<PermissionKey[]> {
    if (roles.includes('admin')) return [...ALL_KEYS];
    const sets = await Promise.all(roles.map((r) => this.resolveRolePermissions(r)));
    return expandPermissions(sets.flat());
  }

  /** 单点判定：edit 蕴含 view，查 :view 时 :edit 在列也算有 */
  hasPermission(granted: PermissionKey[] | ReadonlySet<string>, key: PermissionKey): boolean {
    const set = granted instanceof Set ? granted : new Set<string>(granted);
    if (set.has(key)) return true;
    if (key.endsWith(':view')) return set.has(key.replace(/:view$/, ':edit'));
    return false;
  }

  async getRolePermissions(role: Role): Promise<{ role: Role; permissions: PermissionKey[]; isDefault: boolean }> {
    if (role === 'admin') return { role, permissions: [...ALL_KEYS], isDefault: true };
    const rows = await this.db.listRolePermissions(role);
    if (rows.length === 0) return { role, permissions: [...DEFAULT_ROLE_PERMISSIONS[role]], isDefault: true };
    return {
      role,
      permissions: expandPermissions(rows.filter((r) => r.granted).map((r) => r.permission)),
      isDefault: false,
    };
  }

  /**
   * 全量替换某角色的授权：60 个 key 一行一写（granted 布尔），之后该角色以 DB 为准。
   * admin 不可改——管理员恒为全部，改了会与守卫的 admin 全放行冲突。
   */
  async saveRolePermissions(
    role: Role,
    permissions: PermissionKey[],
  ): Promise<{ role: Role; permissions: PermissionKey[]; isDefault: boolean }> {
    if (role === 'admin') throw new DomainError('INVALID_STATE', '管理员默认拥有全部权限，不可修改', 400);
    const granted = expandPermissions(permissions);
    const now = new Date().toISOString();
    const rows: RolePermission[] = ALL_KEYS.map((key) => ({
      id: randomUUID(),
      tenantId: TENANT_ID,
      role,
      permission: key,
      granted: granted.includes(key),
      createdAt: now,
      updatedAt: now,
    }));
    await this.db.saveRolePermissions(role, rows);
    return { role, permissions: granted, isDefault: false };
  }

  async getMyPermissions(roles: Role[]): Promise<PermissionKey[]> {
    return this.resolvePermissions(roles);
  }
}
