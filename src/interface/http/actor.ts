import type { Role } from '@erp/contracts';
import type { ApprovalActor } from '../../application/approval.service';

/** req.user（auth.guard 写入 username + roles）→ 审批 actor */
export function actorOf(req?: { user?: { username?: string; roles?: string[] } }): ApprovalActor {
  return {
    username: req?.user?.username ?? 'system',
    roles: (req?.user?.roles ?? []) as Role[],
  };
}
