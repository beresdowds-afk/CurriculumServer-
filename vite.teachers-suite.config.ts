import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * Dedicated Vite PWA configuration for the independent Teacher's Suite application.
 * Produces an installable standalone PWA bundle in dist/teachers-suite-app.
 *
 * Security Invariant:
 *   Workbox caches static UI shell assets ONLY. All `/api/v1/teachers-suite/*` and `/api/v1/f18/*`
 *   endpoints are explicitly set to `NetworkOnly` so authenticated private teaching assets are
 *   never stored in shared device Service Worker caches.
 */
export default defineConfig(() => {
  return {
    root: path.resolve(__dirname, 'apps/teachers-suite'),
    publicDir: path.resolve(__dirname, 'public'),
    cacheDir: path.resolve(__dirname, 'node_modules/.vite-teachers-suite'),
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['pwa-192x192.png', 'pwa-512x512.png', 'pwa-maskable-512x512.png', 'apple-touch-icon.png'],
        manifest: {
          id: '/',
          name: "Curriculum Server Teacher's Suite",
          short_name: 'TeacherSuite',
          description:
            'Independent teacher studio for Lesson Notes, F16 Lecture Notes, F17 Teaching Guides, and F18 Curriculum Flow student publishing.',
          theme_color: '#0f172a',
          background_color: '#fafaf9',
          display: 'standalone',
          orientation: 'portrait',
          scope: '/',
          start_url: '/',
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any'
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any'
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable'
            }
          ]
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,png,svg,ico,woff2}'],
          navigateFallbackDenylist: [/^\/api\//],
          runtimeCaching: [
            {
              urlPattern: ({ url }) => url.pathname.startsWith('/api/'),
              handler: 'NetworkOnly'
            }
          ]
        },
        devOptions: {
          enabled: true
        }
      })
    ],
    define: {
      __CURRICULUM_APP_IDENTITY__: JSON.stringify('teachers_suite'),
      'import.meta.env.VITE_APP_IDENTITY': JSON.stringify('teachers_suite')
    },
    resolve: {
      dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
      alias: {
        '@': path.resolve(__dirname, '.'),
        '@shared-ui': path.resolve(__dirname, 'packages/shared-ui/src/index.tsx'),
        '@shared-types': path.resolve(__dirname, 'packages/shared-types/src/index.ts')
      }
    },
    optimizeDeps: {
      noDiscovery: true,
      include: [
        'react',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-dom',
        'react-dom/client',
        'lucide-react',
        'jspdf'
      ]
    },
    build: {
      outDir: path.resolve(__dirname, 'dist/teachers-suite-app'),
      emptyOutDir: true
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      fs: {
        allow: [path.resolve(__dirname, '.')]
      }
    }
  };
});
