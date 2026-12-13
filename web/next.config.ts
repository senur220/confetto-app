import type { NextConfig } from 'next';

// trailingSlash: the export writes b/index.html and c/index.html, the shells the Worker serves for any code or id.
const config: NextConfig = { output: 'export', trailingSlash: true, images: { unoptimized: true } };
export default config;
