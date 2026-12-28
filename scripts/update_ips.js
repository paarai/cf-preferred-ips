#!/usr/bin/env node
// 拉取公开 Cloudflare 优选 IP 列表，规范化为 WorkerVless2sub 的 ADDAPI 格式
const fs = require('fs');
const path = require('path');

const SOURCES = [
  'https://raw.githubusercontent.com/cmliu/WorkerVless2sub/main/addressesapi.txt',
  'https://raw.githubusercontent.com/joname1/BestCFip/main/ipv4.txt',
  'https://ips.gaoji.uk/best_ips.txt',
];
const CF_TLS_PORTS = new Set(['443', '2053', '2083', '2087', '2096', '8443']);
const MAX_ENTRIES = 100;
const OUT = path.resolve(__dirname, '..', 'ips.txt');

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

(async () => {
  const perSource = [];
  for (const url of SOURCES) {
    const list = [];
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
        list.push(`${m[1]}:${port}#${cleanRemark(remark)}`);
      }
    } catch (e) {
      console.error(`[WARN] skip ${url}: ${e.message}`);
    }
    perSource.push(list);
  }

  // 轮询合并各源，保证每个数据源的地址都能进入订阅，而非被前一个源挤掉
  const seen = new Set();
  const entries = [];
  const maxLen = Math.max(0, ...perSource.map(list => list.length));
  for (let i = 0; i < maxLen; i++) {
    for (const list of perSource) {
      const item = list[i];
      if (!item) continue;
      const key = item.split('#')[0];
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(item);
    }
  }
  if (entries.length === 0) {
    console.error('[ERROR] no valid addresses fetched');
    process.exit(1);
  }
  const out = entries.slice(0, MAX_ENTRIES).join('\n') + '\n';
  fs.writeFileSync(OUT, out, 'utf8');
  console.log(`wrote ${Math.min(entries.length, MAX_ENTRIES)} addresses to ${OUT}`);
})();
