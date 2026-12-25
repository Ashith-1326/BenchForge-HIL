/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  reactStrictMode: true,
  poweredByHeader: false,
  experimental: {
    // Enables React <ViewTransition> support (Next 15.5 flag). Chrome stays
    // persistent; MissionStage handles the content-plane transition today.
    viewTransition: true,
  },
};
export default nextConfig;
