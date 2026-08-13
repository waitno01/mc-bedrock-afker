module.exports = {
  apps: [
    {
      name: 'afker',
      script: 'src/index.js',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '9000M',
      node_args: '--max-old-space-size=8192',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'production',
        NODE_OPTIONS: '--dns-result-order=ipv4first',
        FORCE_COLOR: '1',
      },
    },
  ],
};
