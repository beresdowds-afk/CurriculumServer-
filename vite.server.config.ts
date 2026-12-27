import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

// Dedicated Vite build configuration for Curriculum Server (SaaS Control Plane)
// Produces an immutable, standalone Curriculum Server frontend bundle in dist/server-app.
export default defineConfig(() => {
  return {
    root: path.resolve(__dirname, 'apps/curriculum-server'),
    publicDir: path.resolve(__dirname, 'public'),
    cacheDir: path.resolve(__dirname, 'node_modules/.vite-curriculum-server'),
    plugins: [react(), tailwindcss()],
    define: {
      __CURRICULUM_APP_IDENTITY__: JSON.stringify('curriculum_server'),
      'import.meta.env.VITE_APP_IDENTITY': JSON.stringify('curriculum_server'),
    },
    resolve: {
      dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
      alias: {
        '@': path.resolve(__dirname, '.'),
        '@shared-ui': path.resolve(__dirname, 'packages/shared-ui/src/index.tsx'),
        '@shared-types': path.resolve(__dirname, 'packages/shared-types/src/index.ts'),
      },
    },
    optimizeDeps: {
      noDiscovery: true,
      include: [
        'react',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-dom',
        'react-dom/client',
        'firebase/app',
        'firebase/auth',
        'firebase/firestore',
        'lucide-react',
        'recharts',
        'jspdf',
        'd3',
      ],
    },
    build: {
      outDir: path.resolve(__dirname, 'dist/server-app'),
      emptyOutDir: true,
      rollupOptions: {
        output: {
          entryFileNames: 'assets/curriculum-server-[name]-[hash].js',
          chunkFileNames: 'assets/curriculum-server-chunk-[name]-[hash].js',
          assetFileNames: 'assets/curriculum-server-[name]-[hash][extname]',
        },
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      ...(process.env.DISABLE_HMR === 'true' ? { ws: false as const } : {}),
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      fs: {
        allow: [path.resolve(__dirname, '.')],
      },
    },
  };
});
