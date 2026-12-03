// Prod writes over HTTP: the shell commands that send a write (POST/PUT/PATCH/DELETE, a body, a form, an upload) to a production
// host. On production a check is navigate + GET only; the guard refuses these unless the agent has allowProdWrite.
// The host list is config (guard.prodHosts: { hosts: ["example.com", "*.example.com"], nonProd: "<regex on one DNS label>" }).
// Heuristic on purpose, like the rest of the guard: a URL built in a variable is not seen.

const WRITE_METHOD = /^(POST|PUT|PATCH|DELETE)$/i;
// curl short options that take a value (the rest of a cluster, or the next word, is that value).
const CURL_ARG = 'XdFTHouAebcmxErKwyYzCDPQtU';

/** Pure: is `host` a production host? `*.x` matches every subdomain of x; a label matching nonProd (rc, dev…) is not prod. */
export function isProdHost(host, cfg = {}) {
  const h = String(host ?? '').toLowerCase().replace(/\.$/, '').replace(/:\d+$/, '');
  if (!h) return false;
  const hit = (cfg.hosts ?? []).some((p) => { const x = String(p).toLowerCase(); return x.startsWith('*.') ? h.endsWith(x.slice(1)) : h === x; });
  if (!hit) return false;
  const non = cfg.nonProd ? new RegExp(cfg.nonProd, 'i') : null;
  return !(non && h.split('.').some((label) => non.test(label)));
}

/** Command segments: split at newline ; && || | & outside quotes. */
function segmentsOf(text) {
  const out = []; let cur = ''; let q = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { cur += ch; if (ch === '\\' && q === '"') cur += text[++i] ?? ''; else if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '\\') { if (text[i + 1] === '\n') { i++; cur += ' '; continue; } cur += ch + (text[++i] ?? ''); continue; }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') { if (cur.trim()) out.push(cur); cur = ''; if (text[i + 1] === ch && ch !== '\n') i++; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
const wordsOf = (seg) => (seg.match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])([\s\S]*)\1$/, '$2'));
const hostOf = (w) => { const m = /^(?:https?:\/\/)?([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?::\d+)?(?:[/?#]|$)/i.exec(w); return m && !/^-/.test(w) ? m[1].toLowerCase() : null; };
const urlHosts = (text) => [...String(text).matchAll(/\bhttps?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi)].map((m) => m[1].toLowerCase());

/** Pure: the write method a curl / wget / httpie call sends, or null for a read. */
function writeOf(verb, args) {
  const has = (re) => args.some((w) => re.test(w));
  const val = (re) => { const i = args.findIndex((w) => re.test(w)); if (i < 0) return null; const w = args[i]; return w.includes('=') && /^--/.test(w) ? w.split('=')[1] : /^-X\w+/.test(w) ? w.slice(2) : args[i + 1]; };
  if (verb === 'curl') {
    // Short flags cluster (-sSX POST, -sd x): split them; a flag that takes a value ends the cluster.
    const flags = []; let method = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^--request(=|$)/.test(a)) { method = a.includes('=') ? a.split('=')[1] : args[++i]; continue; }
      if (/^--/.test(a)) { flags.push(a.replace(/=.*$/, '')); continue; }
      if (!/^-[a-zA-Z]/.test(a)) continue;
      for (let j = 1; j < a.length; j++) {
        const f = a[j]; flags.push(`-${f}`);
        if (CURL_ARG.includes(f)) { const v = a.slice(j + 1) || args[++i]; if (f === 'X') method = v; break; }
      }
    }
    if (method) return WRITE_METHOD.test(method) ? method.toUpperCase() : null;
    const on = (re) => flags.some((f) => re.test(f));
    if (on(/^(-G|--get|-I|--head)$/)) return null;
    if (on(/^(-T|--upload-file)$/)) return 'PUT';
    return on(/^(-d|--data|--data-\w+|--json|-F|--form|--form-string)$/) ? 'POST' : null;
  }
  if (verb === 'wget') {
    const m = val(/^--method(=.*)?$/);
    if (m) return WRITE_METHOD.test(m) ? m.toUpperCase() : null;
    return has(/^--(post-data|post-file|body-data|body-file)(=.*)?$/) ? 'POST' : null;
  }
  // httpie / xh: `http [flags] [METHOD] URL [items]`; a data item (k=v, k:=v, k@file) makes it a POST
  const rest = args.filter((w) => !w.startsWith('-'));
  if (rest[0] && /^[A-Z]+$/.test(rest[0])) return WRITE_METHOD.test(rest[0]) ? rest[0] : null;
  return rest.slice(1).some((w) => /^[\w.[\]-]+(:=|=|@)/.test(w) && !/^[\w-]+==/.test(w)) ? 'POST' : null;
}

/** Pure: every write to a prod host in a shell command -> [{ host, method, text }] (text = the command segment). */
export function prodWrites(command, cfg = {}) {
  const c = String(command ?? '');
  const out = [];
  for (const seg of segmentsOf(c)) {
    const words = wordsOf(seg.trim().replace(/^[({!\s]+/, ''));
    while (words.length > 1 && (/^\w+=/.test(words[0]) || /^(sudo|command|exec|time|nohup|nice|env|then|do|else|xargs)$/.test(words[0]))) words.shift();
    const verb = (words.shift() ?? '').replace(/^.*\//, '');
    if (!/^(curl|wget|http|https|xh|xhs)$/.test(verb)) continue;
    const ui = words.findIndex((w) => w === '--url');
    const hosts = [...(ui >= 0 ? [hostOf(words[ui + 1] ?? '')] : []), ...words.map(hostOf)].filter(Boolean);
    const host = hosts.find((h) => isProdHost(h, cfg));
    if (!host) continue;
    const method = writeOf(verb === 'xhs' || verb === 'https' ? 'http' : verb === 'xh' ? 'http' : verb, words);
    if (method) out.push({ host, method, text: seg.trim() });
  }
  // Inline code (node/python/deno/bun/ruby -e or a heredoc): a prod URL and a write call anywhere in the same command.
  if (/\b(node|python[\d.]*|deno|bun|ruby|perl)\b/.test(c)) {
    const host = urlHosts(c).find((h) => isProdHost(h, cfg));
    const m = /\bmethod\s*[:=]\s*['"`]?(POST|PUT|PATCH|DELETE)\b/i.exec(c) ?? /\b(?:axios|requests|httpx|got|ky|superagent|session|client)\.(post|put|patch|delete)\s*\(/i.exec(c);
    if (host && m && !out.some((x) => x.host === host)) out.push({ host, method: m[1].toUpperCase(), text: c.trim() });
  }
  return out;
}

/** Pure: why a command may not run under this prod-host config, or null. */
export function prodWriteRefusal(command, cfg) {
  const h = prodWrites(command, cfg)[0];
  return h ? `${h.method} to production host ${h.host}: on production a check is navigate + GET only, never a write call (set allowProdWrite on the agent for a reviewed exception)` : null;
}
