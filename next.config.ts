import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Enable standalone output for Docker deployment
  output: 'standalone',
  
  // Disable image optimization for simpler deployment (can enable later with proper config)
  images: {
    unoptimized: true,
  },

  // The render lab's real-mail corpus and screenshot output never ship: the dev-only corpus route reads
  // .render-corpus/ at runtime, which output tracing could otherwise copy into .next/standalone.
  outputFileTracingExcludes: {
    '/api/dev/**': ['./.render-corpus/**/*', './scripts/render/**/*'],
    '**': ['./.render-corpus/**/*', './scripts/render/out/**/*', './scripts/render/tmp/**/*'],
  },
};

export default nextConfig;
