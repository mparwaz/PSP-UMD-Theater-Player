import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

const COOP_COEP_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function ffmpegCoreAssetsPlugin(): Plugin {
  const ffmpegCoreDir = path.resolve(__dirname, 'node_modules/@ffmpeg/core/dist/esm');

  return {
    name: 'serve-and-copy-ffmpeg-core',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

        const urlPath = (req.url || '').split('?')[0];
        if (urlPath === '/ffmpeg-core/ffmpeg-core.js' || urlPath === '/ffmpeg-core/ffmpeg-core.wasm') {
          const filename = path.basename(urlPath);
          const filePath = path.join(ffmpegCoreDir, filename);
          if (fs.existsSync(filePath)) {
            res.setHeader(
              'Content-Type',
              filename.endsWith('.wasm') ? 'application/wasm' : 'application/javascript; charset=utf-8',
            );
            res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
            fs.createReadStream(filePath).pipe(res);
            return;
          }
        }
        next();
      });
    },
    closeBundle(error?: Error): void {
      if (error) return;
      const distCoreDir = path.resolve(__dirname, 'dist/ffmpeg-core');
      if (fs.existsSync(ffmpegCoreDir)) {
        fs.mkdirSync(distCoreDir, {recursive: true});
        for (const file of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
          const src = path.join(ffmpegCoreDir, file);
          if (fs.existsSync(src)) {
            fs.copyFileSync(src, path.join(distCoreDir, file));
          }
        }
      }
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      ffmpegCoreAssetsPlugin(),
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    worker: {
      format: 'es' as const,
    },
    optimizeDeps: {
      exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
    },
    server: {
      headers: COOP_COEP_HEADERS,
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    preview: {
      headers: COOP_COEP_HEADERS,
    },
  };
});
