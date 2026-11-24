import { toast } from '../../components/ui';

/* 系统设置三标签共用的「大白话」词汇表与工具（把术语藏在背后） */
export const ROLE_WORD: Record<string, string> = { viewer: '只读', operator: '操作员', editor: '编辑者', admin: '管理员' };
export const ROLE_DESC: Record<string, string> = {
  viewer: '只能查询 / 看 / 统计 / 地图',
  operator: '手机 / 平板上干活：活化 / 转板 / 转冻存管 / 巡检 / 批量补录；主数据只读',
  editor: '能录入 / 改 / 打印；不能批量迁移',
  admin: '什么都能，含批量迁移',
};
export const ROLE_ORDER = ['viewer', 'operator', 'editor', 'admin'] as const;

export type User = {
  id: string; username: string; role: string; display_name: string | null;
  status: string | null; last_login_at: string | null; created_at: string;
};

export async function copyText(text: string, label = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label, 'ok');
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy');
      document.body.removeChild(ta); toast(label, 'ok');
    } catch { toast('复制失败，请手动选中', 'danger'); }
  }
}
