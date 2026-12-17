import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

// Serve face-api model weights from node_modules at /models (no download step).
const modelDir = path.resolve('node_modules/@vladmandic/face-api/model');
const MODELS = ['tiny_face_detector_model', 'face_landmark_68_tiny_model', 'face_recognition_model', 'face_expression_model'];

export default defineConfig({
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false } },
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  plugins: [
    {
      name: 'face-models',
      configureServer(server) {
        server.middlewares.use('/models', (req, res, next) => {
          const file = path.join(modelDir, path.basename(req.url ?? ''));
          if (!fs.existsSync(file)) return next();
          res.setHeader('Content-Type', file.endsWith('.json') ? 'application/json' : 'application/octet-stream');
          fs.createReadStream(file).pipe(res);
        });
      },
      generateBundle() {
        for (const m of MODELS) {
          for (const ext of ['-weights_manifest.json', '.bin']) {
            const name = `${m}${ext}`;
            this.emitFile({ type: 'asset', fileName: `models/${name}`, source: fs.readFileSync(path.join(modelDir, name)) });
          }
        }
      },
    },
  ],
});
