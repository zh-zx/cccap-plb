import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { backupDb } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKUP_DIR = path.join(__dirname, '../../data/backups');

export default async function dbadminRoutes(fastify) {
  fastify.post('/api/dbadmin/backup', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = `plb-backup-${Date.now()}.db`;
    backupDb(path.join(BACKUP_DIR, file));
    writeAudit({ table: 'db', recordId: file, action: 'BACKUP', req });
    return { success: true, file };
  });
  fastify.get('/api/dbadmin/backups', { preHandler: [authMiddleware, adminOnly] }, async () => {
    if (!fs.existsSync(BACKUP_DIR)) return { items: [] };
    const items = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.db'))
      .map(f => ({ file: f, size: fs.statSync(path.join(BACKUP_DIR, f)).size, mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    return { items };
  });
}
