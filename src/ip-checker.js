/**
 * IP Checker Module
 * Checks the external IP address to verify proxy usage
 */

const https = require('https');
const http = require('http');

/**
 * Check external IP address
 * @param {Object} proxyAgent - Optional SOCKS5 proxy agent
 * @returns {Promise<string>} External IP address
 */
async function checkExternalIP(proxyAgent = null) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.ipify.org',
      port: 443,
      path: '/?format=json',
      method: 'GET',
      timeout: 5000  // Reduced from 10s to 5s to fail faster
    };

    if (proxyAgent) {
      options.agent = proxyAgent;
    }

    const req = https.request(options, (res) => {
      let data = '';

      res.on('data', (chunk) => {
        data += chunk;
      });

      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve(json.ip);
        } catch (err) {
          reject(new Error('Failed to parse IP response'));
        }
      });
    });

    req.on('error', (err) => {
      reject(err);
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('IP check timeout'));
    });

    req.end();
  });
}

/**
 * Check IP through SOCKS5 proxy
 * @param {Object} proxyConfig - SOCKS5 proxy configuration
 * @returns {Promise<string>} External IP address
 */
async function checkIPThroughSocks5(proxyConfig) {
  const { SocksProxyAgent } = require('socks-proxy-agent');
  
  const proxyUrl = proxyConfig.username && proxyConfig.password
    ? `socks5://${proxyConfig.username}:${proxyConfig.password}@${proxyConfig.host}:${proxyConfig.port}`
    : `socks5://${proxyConfig.host}:${proxyConfig.port}`;
  
  const agent = new SocksProxyAgent(proxyUrl);
  
  return checkExternalIP(agent);
}

module.exports = {
  checkExternalIP,
  checkIPThroughSocks5
};
