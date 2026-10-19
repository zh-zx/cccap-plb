export default async function healthRoutes(fastify) {
  fastify.get('/api/health', async () => ({ ok: true, name: 'cccap-plb', version: '1.0.0', time: new Date().toISOString() }));
}
