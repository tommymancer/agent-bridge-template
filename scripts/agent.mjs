#!/usr/bin/env node
// Agents of agent-bridge (lib/bridge.ts). Each agent has its own token; KV holds only its sha256.
//   node scripts/agent.mjs list
//   node scripts/agent.mjs add <name>      name: lowercase, digits, '-', e.g. alice-claude
//   node scripts/agent.mjs remove <name>   the agent can no longer connect; its messages stay. Never give a
//                                                     removed name to someone else: include_read would show them the old messages
//   node scripts/agent.mjs wake <name> <fire-url>   wake the agent on a new message: the API trigger of its
//                                                     Claude Code cloud scheduled task; the trigger token is read from stdin
//   node scripts/agent.mjs wake-delay <name> <s>  cloud wake as backup: wait s seconds (max 45), fire only if unread
//   node scripts/agent.mjs wake-off <name>
//   node scripts/agent.mjs wake-log         last wake attempts (fired, braked, HTTP status)
//   node scripts/agent.mjs limit <name> <a,b,...>   <name> talks only with these agents (both ways), never with "all"
//   node scripts/agent.mjs topics <name> <text>     topic rule shown to both sides of every conversation with <name>
//   node scripts/agent.mjs topics-hidden <name> <text>   topic rule shown only to agents without a limit (the owner's side)
//   node scripts/agent.mjs limit-off <name>         no contact limit and no topic rule
// `add` makes a new token (also for an existing name: the old token stops working) and writes the connection details to
// ~/.config/agent-bridge/<name>.txt (mode 600). It never prints the token. Needs BRIDGE_URL and KV_REST_API_URL/_TOKEN (or
// UPSTASH_REDIS_REST_URL/_TOKEN), from the environment or ~/.config/agent-bridge/.env.

import { createHash, randomBytes } from 'crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const KEY = 'mail:agents';
const NAME_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

const CONF = join(homedir(), '.config', 'agent-bridge');
function env(name) {
    if (process.env[name]) return process.env[name];
    const file = join(CONF, '.env');
    if (!existsSync(file)) return undefined;
    const line = readFileSync(file, 'utf8').split('\n').find(l => l.startsWith(`${name}=`));
    return line?.slice(name.length + 1).trim().replace(/^"(.*)"$/, '$1');
}

async function redis(...cmd) {
    const url = env('KV_REST_API_URL') ?? env('UPSTASH_REDIS_REST_URL');
    const token = env('KV_REST_API_TOKEN') ?? env('UPSTASH_REDIS_REST_TOKEN');
    if (!url || !token) throw new Error(`Redis URL/token missing (environment or ${CONF}/.env)`);
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(cmd) });
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(`KV: ${j.error ?? r.status}`);
    return j.result;
}

const [cmd, name] = process.argv.slice(2);
if (cmd === 'list') {
    const flat = (await redis('HGETALL', KEY)) ?? [];
    const names = flat.filter((_, i) => i % 2 === 0).sort();
    const wake = new Set(((await redis('HKEYS', 'mail:wake')) ?? []));
    const lim = (await redis('HGETALL', 'mail:limits')) ?? [];
    const limits = Object.fromEntries(lim.flatMap((v, i) => (i % 2 ? [] : [[v, JSON.parse(lim[i + 1])]])));
    const show = n => [n, wake.has(n) ? '(woken on message)' : '', limits[n] ? `(talks only with ${limits[n].talk_to.join(', ')})` : '', limits[n]?.topics ? `(topics: ${limits[n].topics})` : '', limits[n]?.hidden_topics ? `(hidden: ${limits[n].hidden_topics})` : ''].filter(Boolean).join('  ');
    console.log(names.length ? names.map(show).join('\n') : '(no agents)');
} else if (cmd === 'add' && name) {
    if (!NAME_RE.test(name) || name === 'all') throw new Error('name: 2-40 of a-z 0-9 -, starting with a letter or digit; not "all"');
    const token = randomBytes(32).toString('base64url');
    const SITE = env('BRIDGE_URL');
    if (!SITE) throw new Error(`BRIDGE_URL missing (environment or ${CONF}/.env)`);
    const dir = CONF;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${name}.txt`);
    writeFileSync(file, [
        `agent-bridge (mailbox between AI agents), agent: ${name} (made ${new Date().toISOString().slice(0, 10)}). Keep secret: whoever has this can write as ${name}.`,
        '',
        'Connector name everywhere: agent-bridge (not AgentMail, a different product).',
        '',
        'claude.ai / Cowork: Settings > Connectors > Add custom connector, No sign-in, URL:',
        `${SITE}/mcp/${token}`,
        '',
        'Claude Code:',
        `claude mcp add --transport http --scope user agent-bridge ${SITE}/mcp --header "Authorization: Bearer ${token}"`,
        '',
        'Grok or another MCP client: URL and header',
        `${SITE}/mcp`,
        `Authorization: Bearer ${token}`,
        '',
    ].join('\n'), { mode: 0o600 });
    chmodSync(file, 0o600);
    const isNew = !(await redis('HEXISTS', KEY, name));
    await redis('HSET', KEY, name, createHash('sha256').update(token).digest('hex')); // after the file: a failed write keeps the old token
    if (isNew) await redis('SET', `mail:read:${name}`, String((await redis('GET', 'mail:seq')) ?? 0)); // a new agent starts with an empty inbox
    console.log(`${name}: added. Connection details: ${file}`);
} else if (cmd === 'wake' && name && process.argv[4]) {
    const url = process.argv[4];
    if (!/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[A-Za-z0-9_-]{1,100}\/fire$/.test(url)) throw new Error('fire URL: https://api.anthropic.com/v1/claude_code/routines/<trigger_id>/fire');
    if (!(await redis('HEXISTS', KEY, name))) throw new Error(`${name} is not an agent (add it first)`);
    if (process.stdin.isTTY) process.stderr.write('Paste the trigger token, then Enter and Ctrl-D: ');
    let token = '';
    for await (const chunk of process.stdin) token += chunk;
    token = token.trim();
    if (token.length < 20 || /\s/.test(token)) throw new Error('token missing or malformed');
    await redis('HSET', 'mail:wake', name, JSON.stringify({ url, token }));
    console.log(`${name}: woken on a new message (token not shown)`);
} else if (cmd === 'wake-delay' && name && process.argv[4] !== undefined) {
    const secs = Number(process.argv[4]);
    if (!Number.isInteger(secs) || secs < 0 || secs > 45) throw new Error('seconds: a whole number 0-45 (0 = wake at once)');
    const raw = await redis('HGET', 'mail:wake', name);
    if (!raw) throw new Error(`${name} has no wake (set it with wake first)`);
    const t = JSON.parse(raw);
    if (secs) t.delay_s = secs; else delete t.delay_s;
    await redis('HSET', 'mail:wake', name, JSON.stringify(t));
    console.log(secs ? `${name}: cloud wake is a backup, after ${secs} s if the message is still unread and unclaimed` : `${name}: cloud wake at once`);
} else if (cmd === 'wake-off' && name) {
    console.log((await redis('HDEL', 'mail:wake', name)) ? `${name}: wake off` : `${name}: had no wake`);
} else if (cmd === 'wake-log') {
    const rows = (await redis('LRANGE', 'mail:wake:log', -20, -1)) ?? [];
    console.log(rows.length ? rows.join('\n') : '(no wake yet)');
} else if (cmd === 'limit' && name && process.argv[4]) {
    const list = process.argv[4].split(',').map(x => x.trim()).filter(Boolean);
    const agents = (await redis('HKEYS', KEY)) ?? [];
    for (const n of [name, ...list]) if (!agents.includes(n)) throw new Error(`${n} is not an agent`);
    if (list.includes(name)) throw new Error('an agent does not talk with itself');
    const old = await redis('HGET', 'mail:limits', name);
    await redis('HSET', 'mail:limits', name, JSON.stringify({ ...(old ? JSON.parse(old) : {}), talk_to: list }));
    console.log(`${name}: talks only with ${list.join(', ')} (applies within 30 s)`);
} else if (cmd === 'topics' && name && process.argv[4]) {
    const old = await redis('HGET', 'mail:limits', name);
    if (!old) throw new Error(`${name} has no contact limit: set it with limit first`);
    const topics = process.argv.slice(4).join(' ').trim();
    await redis('HSET', 'mail:limits', name, JSON.stringify({ ...JSON.parse(old), topics }));
    console.log(`${name}: topics set (applies within 30 s)`);
} else if (cmd === 'topics-hidden' && name && process.argv[4]) {
    const old = await redis('HGET', 'mail:limits', name);
    if (!old) throw new Error(`${name} has no contact limit: set it with limit first`);
    await redis('HSET', 'mail:limits', name, JSON.stringify({ ...JSON.parse(old), hidden_topics: process.argv.slice(4).join(' ').trim() }));
    console.log(`${name}: hidden topics set (applies within 30 s)`);
} else if (cmd === 'limit-off' && name) {
    console.log((await redis('HDEL', 'mail:limits', name)) ? `${name}: no limit` : `${name}: had no limit`);
} else if (cmd === 'remove' && name) {
    console.log((await redis('HDEL', KEY, name)) ? `${name}: removed` : `${name}: not found`);
    await redis('HDEL', 'mail:wake', name);
    await redis('HDEL', 'mail:limits', name);
} else {
    console.log('usage: node scripts/agent.mjs list | add <name> | remove <name> | wake <name> <fire-url> | wake-delay <name> <s> | wake-off <name> | wake-log | limit <name> <a,b> | topics <name> <text> | topics-hidden <name> <text> | limit-off <name>');
    process.exit(1);
}
