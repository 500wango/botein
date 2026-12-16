import { randomBytes, scryptSync } from 'node:crypto';
import { closePool, getPool } from './pool.ts';

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const pool = getPool();

  try {
    if (args.length === 0 || args[0] === '--list' || args[0] === '-l') {
      const res = await pool.query<{
        username: string;
        display_name: string;
        role: string;
        status: string;
        email: string;
      }>(
        `SELECT username, display_name, role, status, email
         FROM users
         ORDER BY (role = 'OWNER') DESC, created_at ASC`,
      );
      if (res.rows.length === 0) {
        console.log('[auth:reset-owner] 当前数据库暂无任何用户，请直接打开网页完成首次负责人初始化。');
      } else {
        console.log('[auth:reset-owner] 当前账号列表：');
        for (const u of res.rows) {
          console.log(`  - ${u.username} (${u.display_name || '-'}) | ${u.role} | ${u.status}${u.email ? ` | ${u.email}` : ''}`);
        }
        console.log('\n重置密码用法：npm run auth:reset-owner -- <账号名> <新密码(至少8位)>');
      }
      return;
    }

    const username = String(args[0] || '').trim().toLowerCase();
    const newPassword = String(args[1] || '');
    if (!username || newPassword.length < 8) {
      console.error('用法：npm run auth:reset-owner -- <账号名> <新密码(至少8位)>');
      process.exitCode = 1;
      return;
    }

    const updated = await pool.query<{ id: string; username: string; role: string }>(
      `UPDATE users
       SET password_hash = $2,
           status = 'ACTIVE',
           role = 'OWNER'
       WHERE LOWER(username) = $1
       RETURNING id, username, role`,
      [username, hashPassword(newPassword)],
    );

    if (updated.rows.length === 0) {
      console.error(`[auth:reset-owner] 未找到账号 "${username}"，请先执行 --list 查看已有账号。`);
      process.exitCode = 1;
      return;
    }

    const user = updated.rows[0];
    await pool.query('DELETE FROM user_sessions WHERE user_id = $1', [user.id]);
    console.log(`[auth:reset-owner] 已重置账号 "${user.username}" 的密码（角色=${user.role}，状态=ACTIVE），并吊销全部旧会话。`);
  } finally {
    await closePool();
  }
}

main().catch((err) => {
  console.error('[auth:reset-owner] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
