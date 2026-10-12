import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(__dirname, '../../data/uploads');

export default async function uploadRoutes(fastify) {
  fastify.post('/api/uploads', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const id = crypto.randomUUID();
    const stored = `${id}${path.extname(file.filename || '')}`;
    const buf = await file.toBuffer();
    fs.writeFileSync(path.join(UPLOAD_DIR, stored), buf);
    run('INSERT INTO upload_file (id, original_name, stored_name, mime, size, uploaded_by, ref_table, ref_id) VALUES (?,?,?,?,?,?,?,?)',
      [id, file.filename || '', stored, file.mimetype || '', buf.length, req.user.id, req.query?.ref_table || '', req.query?.ref_id || '']);
    return { id, name: file.filename, size: buf.length };
  });
}
