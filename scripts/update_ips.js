#!/usr/bin/env node
// 拉取 Cloudflare 优选 IP，做 TLS 连通性探测 + 速度过滤后写入 ADDAPI 用的 ips.txt
const fs = require('fs');
const path = require('path');
const tls = require('tls');

const SOURCES = [
  'https://raw.githubusercontent.com/cmliu/WorkerVless2sub/main/addressesapi.txt',
  'https://ips.gaoji.uk/best_ips.txt',
];
const CF_TLS_PORTS = new Set(['443', '2053', '2083', '2087', '2096', '8443']);
const MAX_ENTRIES = 20;
const MIN_SPEED_MBPS = 5; // 测速源里低于该速度的丢掉
const PROBE_TIMEOUT_MS = 5000;
const CONCURRENCY = 8;
const OUT = path.resolve(__dirname, '..', 'ips.txt');
const sniArgIdx = process.argv.indexOf('--sni');
const SNI = sniArgIdx >= 0 && process.argv[sniArgIdx + 1]
  ? process.argv[sniArgIdx + 1]
  : 'speed.cloudflare.com';

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'WorkerVless2sub-ADDAPI-updater' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// 整理() 会把空格/逗号/竖线/引号当分隔符，备注里只能保留安全字符
function cleanRemark(text) {
  const first = (text || '').split(' ')[0].split('[')[0];
  return first.replace(/[^A-Za-z0-9_-]/g, '') || 'CF';
}

function parseSpeed(text) {
  const m = (text || '').match(/([\d.]+)\s*Mbps/i);
  return m ? parseFloat(m[1]) : 0;
}

function parseLatency(text) {
  const m = (text || '').match(/([\d.]+)\s*ms/i);
  return m ? parseFloat(m[1]) : 99999;
}

// 带 SNI 做 TLS 握手，验证该 IP:端口确实是能处理该域名的 Cloudflare 入口
function probeTls(host, port) {
  return new Promise(resolve => {
    const socket = tls.connect(
      { host, port, servername: SNI, rejectUnauthorized: true, timeout: PROBE_TIMEOUT_MS },
      () => { socket.end(); resolve(true); }
    );
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', () => { socket.destroy(); resolve(false); });
  });
}

async function runPool(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i]);
    }
  }));
  return results;
}

(async () => {
  const candidates = [];
  const seen = new Set();
  for (let sourceIdx = 0; sourceIdx < SOURCES.length; sourceIdx++) {
    const url = SOURCES[sourceIdx];
    try {
      const content = await fetchText(url);
      for (const raw of content.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const [addrPart, remark = ''] = line.split('#');
        const m = addrPart.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?$/);
        if (!m) continue;
        const port = m[2] || '443';
        if (!CF_TLS_PORTS.has(port)) continue;
        const key = `${m[1]}:${port}`;
        if (seen.has(key)) continue;
        const speed = parseSpeed(remark);
        // 测速源带 Mbps 字段时按速度下限过滤；静态优选列表无速度字段则保留待探测
        if (speed > 0 && speed < MIN_SPEED_MBPS) continue;
        seen.add(key);
        candidates.push({ ip: m[1], port, key, remark: cleanRemark(remark), speed, latency: parseLatency(remark), sourceIdx });
      }
    } catch (e) {
      console.error(`[WARN] skip ${url}: ${e.message}`);
    }
  }
  if (candidates.length === 0) {
    console.error('[ERROR] no valid candidates fetched');
    process.exit(1);
  }

  console.log(`probing ${candidates.length} candidates via TLS SNI=${SNI} ...`);
  const ok = await runPool(candidates, CONCURRENCY, async item => {
    const pass = await probeTls(item.ip, item.port);
    return pass ? item : null;
  });
  const alive = ok.filter(Boolean);
  if (alive.length === 0) {
    console.error('[ERROR] all candidates failed TLS probe');
    process.exit(1);
  }

  // 静态源优先（保底已知可用 IP），其余按实测延迟从低到高、速度从高到低
  alive.sort((a, b) => (a.sourceIdx - b.sourceIdx) || (a.latency - b.latency) || (b.speed - a.speed));
  const picked = alive.slice(0, MAX_ENTRIES);
  const out = picked.map(item => `${item.key}#${item.remark}`).join('\n') + '\n';
  fs.writeFileSync(OUT, out, 'utf8');
  console.log(`wrote ${picked.length}/${alive.length} alive addresses to ${OUT}`);
})();
