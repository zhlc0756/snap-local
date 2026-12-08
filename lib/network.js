'use strict';

const os = require('os');

// Virtual / tunnel adapter name patterns to deprioritize so real Wi-Fi / LAN IPs rank first
const VIRTUAL_IFACE_RE = /(docker|br-|veth|virbr|vmnet|vmware|vbox|virtual|wsl|hyper-v|vethernet|tailscale|zerotier|utun|tun|tap|clash|meta|sing|loopback|hamachi|radmin)/i;
const WIFI_IFACE_RE = /(wi-?fi|wlan|en0|wlp|wlo|wireless|无线|wlan0)/i;
const ETH_IFACE_RE = /(eth|enp|eno|ens|ethernet|以太网|本地连接)/i;

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return false;
  }
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

function isCarrierGradeOrFakeRange(ip) {
  // Clash / Surge / fake-ip often uses 198.18.0.0/15; CGNAT / Tailscale uses 100.64.0.0/10
  const parts = ip.split('.').map(Number);
  if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true;
  if (parts[0] === 169 && parts[1] === 254) return true; // link-local APIPA
  return false;
}

function scoreInterface(name, ip) {
  let score = 0;
  const isVirtual = VIRTUAL_IFACE_RE.test(name);
  if (isVirtual) {
    score -= 100;
  }
  if (WIFI_IFACE_RE.test(name)) {
    score += 50; // Wi-Fi gets top priority for phone Wi-Fi pairing
  } else if (ETH_IFACE_RE.test(name)) {
    score += 30;
  }

  if (ip.startsWith('192.168.')) {
    score += 40;
    // Common Docker/VM subnets on Windows/macOS often end in .56.1, .122.1, etc.
    if (/^192\.168\.(56|122|99)\./.test(ip)) score -= 25;
  } else if (ip.startsWith('10.')) {
    score += 25;
  } else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) {
    score += 15;
    if (ip.startsWith('172.17.') || ip.startsWith('172.18.')) score -= 20; // typical Docker bridge
  }

  return score;
}

/**
 * Enumerate local IPv4 network interfaces sorted by likelihood of being the user's Wi-Fi / LAN.
 */
function getLanInterfaces() {
  const nets = os.networkInterfaces();
  const list = [];
  const seen = new Set();

  for (const [name, addrs] of Object.entries(nets)) {
    if (!Array.isArray(addrs)) continue;
    for (const addr of addrs) {
      const family = addr.family === 4 || addr.family === 'IPv4';
      if (!family || addr.internal) continue;
      const ip = addr.address;
      if (!ip || seen.has(ip) || isCarrierGradeOrFakeRange(ip)) continue;
      seen.add(ip);

      const isVirtual = VIRTUAL_IFACE_RE.test(name);
      const isPrivate = isPrivateIPv4(ip);
      const score = scoreInterface(name, ip);

      let kind = 'lan';
      if (isVirtual) kind = 'virtual';
      else if (WIFI_IFACE_RE.test(name)) kind = 'wifi';
      else if (ETH_IFACE_RE.test(name)) kind = 'ethernet';

      list.push({
        name,
        ip,
        kind,
        isPrivate,
        isVirtual,
        score,
        label: `${ip} (${name}${kind === 'wifi' ? ' · Wi-Fi' : isVirtual ? ' · 虚拟网卡' : ''})`,
      });
    }
  }

  list.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return list;
}

function getPrimaryLanIp() {
  const list = getLanInterfaces();
  return list.length > 0 ? list[0].ip : '127.0.0.1';
}

module.exports = {
  getLanInterfaces,
  getPrimaryLanIp,
  isPrivateIPv4,
};
