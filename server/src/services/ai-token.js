import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
function newToken() { const plain = 'plb_' + crypto.randomBytes(20).toString('hex'); return { plain, hash: sha(plain) }; }
export function issue({ name, role, scopes = [], expiresAt = null, createdBy }) {
  const { plain, hash } = newToken(); const id = crypto.randomUUID();
  run('INSERT INTO ai_token (id,name,role,token_hash,scopes_json,expires_at,status,created_by) VALUES (?,?,?,?,?,?,?,?)',
    [id, name || '', role || 'viewer', hash, JSON.stringify(scopes), expiresAt, 'active', createdBy || '']);
  return { id, plain };   // plain 明文仅此一次返回
}
export function verifyToken(plain) {
  const row = get('SELECT * FROM ai_token WHERE token_hash=?', [sha(String(plain || ''))]);
  if (!row || row.status !== 'active') return null;
  if (row.expires_at && new Date(row.expires_at) < new Date()) return null;
  run("UPDATE ai_token SET last_used_at=datetime('now'), use_count=use_count+1 WHERE id=?", [row.id]);
  return { id: row.id, name: row.name, role: row.role, scopes: JSON.parse(row.scopes_json || '[]') };
}
export function list() {
  return all('SELECT id,name,role,scopes_json,status,expires_at,last_used_at,use_count,created_at FROM ai_token ORDER BY created_at DESC');
}
