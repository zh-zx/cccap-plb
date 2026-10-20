import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';

// 局域网 HTTPS 开发配置（手机摄像头扫码用）：
//   cd client && npm run dev:https
// 然后在手机上打开 https://<PC-LAN-IP>:5173 ，忽略自签名证书告警即可。
// getUserMedia（摄像头）要求安全上下文，故手机端必须走 HTTPS；
// 后端仍为 http://localhost:7801，通过下面的 proxy 转发 /api 与 /ws。
// 注意：这是开发用途的自签名证书；生产部署需另行配置正式 HTTPS 服务。
export default defineConfig({
  plugins: [react(), basicSsl()],
  server: {
    host: true, // 监听 0.0.0.0，局域网内手机可访问
    port: 5173,
    proxy: { '/api': 'http://localhost:7801', '/ws': { target: 'ws://localhost:7801', ws: true } },
  },
});
