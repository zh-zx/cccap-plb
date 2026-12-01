import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { run } from '../db/connection.js';
import { getSettingInt } from '../db/settings.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { sanitizeUploadExt, readPartWithLimit } from '../lib/upload-safety.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(__dirname, '../../data/uploads');

export default async function uploadRoutes(fastify) {
  fastify.post('/api/uploads', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    let safeExt;
    try {
      safeExt = sanitizeUploadExt(file.filename || '');
    } catch (e) {
      file.file.resume();
      return reply.status(e.statusCode || 400).send({ error: e.message });
    }
    const maxMb = Math.max(1, getSettingInt('upload.max_mb', 30));
    let buf;
    try {
      buf = await readPartWithLimit(file, maxMb * 1024 * 1024);
    } catch (e) {
      if (e.code === 'FILE_TOO_LARGE') {
        return reply.status(413).send({ error: `文件超过上限 ${maxMb} MB` });
      }
      return reply.status(413).send({ error: '文件过大，读取失败' });
    }
    if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const id = crypto.randomUUID();
    const original = path.basename(file.filename || `${id}${safeExt}`);
    const stored = `${id}${safeExt}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, stored), buf);
    run('INSERT INTO upload_file (id, original_name, stored_name, mime, size, uploaded_by, ref_table, ref_id) VALUES (?,?,?,?,?,?,?,?)',
      [id, original, stored, file.mimetype || '', buf.length, req.user.id, req.query?.ref_table || '', req.query?.ref_id || '']);
    writeAudit({ table: 'upload_file', recordId: id, action: 'CREATE', req, after: { name: original, size: buf.length } });
    return { id, name: original, size: buf.length };
  });
}
