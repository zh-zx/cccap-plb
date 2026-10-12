export default async function healthRoutes(fastify) {
  fastify.get('/api/health', async () => ({ ok: true, name: 'cccap-plb', time: new Date().toISOString() }));
}
