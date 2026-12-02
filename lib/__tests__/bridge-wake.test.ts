#!/usr/bin/env npx tsx
// Wake-up of the agent mailbox (lib/bridge-wake.ts): triggers, receivers, fire request, brakes, read reset, hook.
// Run: npx tsx lib/__tests__/bridge-wake.test.ts

import { CLAIM_KEY, handleMailRpc, READ_KEY, type MailKV, type Message } from '../bridge';
import { brake, FIRE_BETA, loadTriggers, WAKE_DELAY_MAX_S, wakeReceivers, WAKE_KEY, WAKE_LOG_KEY, WAKE_PER_DAY, WAKE_PER_HOUR, WAKE_RETRY_MS, WAKE_STATE_KEY } from '../bridge-wake';
import { assert, assertEq, run, test } from './harness';

function fakeKV(): MailKV & { store: Map<string, unknown>; lists: Map<string, string[]> } {
    const store = new Map<string, unknown>();
    const lists = new Map<string, string[]>();
    const l = (k: string) => lists.get(k) ?? lists.set(k, []).get(k)!;
    const idx = (n: number, len: number) => (n < 0 ? len + n : n);
    return {
        store, lists,
        async incr(k) { const v = Number(store.get(k) ?? 0) + 1; store.set(k, v); return v; },
        async get<T>(k: string) { return (store.get(k) as T) ?? null; }, async set(k, v) { store.set(k, v); },
        async rpush(k, v) { l(k).push(v); }, async llen(k) { return l(k).length; },
        async lrange(k, a, b) { const x = l(k); return x.slice(idx(a, x.length), idx(b, x.length) + 1); },
        async hgetall(k) { return (store.get(k) as Record<string, unknown>) ?? null; },
        async ltrim(k, a, b) { const x = l(k); lists.set(k, x.slice(idx(a, x.length), idx(b, x.length) + 1)); },
    };
}

const URL_A = 'https://api.anthropic.com/v1/claude_code/routines/trig_abc123/fire';
const TOK = 'sk-ant-oat01-' + 'x'.repeat(30);
const NAMES = ['carol-claude', 'alice-claude', 'alice-grok'];
const msg = (id: number, from: string, to: string): Message => ({ id, ts: '', from, to, text: 'hi' });
const withTriggers = () => {
    const kv = fakeKV();
    kv.store.set(WAKE_KEY, {
        'alice-claude': JSON.stringify({ url: URL_A, token: TOK }),
        'carol-claude': { url: URL_A, token: TOK },
        'alice-grok': JSON.stringify({ url: 'https://evil.example/fire', token: TOK }),
        broken: '{',
    });
    return kv;
};
function recorder(status = 200) {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const f = async (url: string, init: { headers: Record<string, string>; body: string }) => { calls.push({ url, headers: init.headers, body: init.body }); return { ok: status < 300, status }; };
    return { calls, f };
}

test('triggers: only api.anthropic.com routine fire URLs with a token', async () => {
    assertEq(Object.keys(await loadTriggers(withTriggers())).sort(), ['alice-claude', 'carol-claude'], 'valid ones');
});

test('backup: a delayed trigger fires only if the message is neither read nor claimed after the wait', async () => {
    const delayed = () => { const kv = fakeKV(); kv.store.set(WAKE_KEY, { 'alice-claude': JSON.stringify({ url: URL_A, token: TOK, delay_s: 40 }) }); return kv; };
    const waits: number[] = []; const sleep = async (ms: number) => { waits.push(ms); };
    let kv = delayed(); let r = recorder();
    await wakeReceivers(kv, msg(9, 'alice-grok', 'alice-claude'), NAMES, new Date(1e12), r.f, async ms => { waits.push(ms); kv.store.set(READ_KEY('alice-claude'), 9); });
    assertEq(r.calls.length, 0, 'read during the wait: no fire');
    assert(String(kv.lists.get(WAKE_LOG_KEY)?.at(-1)).includes('handled locally'), 'logged');
    kv = delayed(); r = recorder();
    await wakeReceivers(kv, msg(9, 'alice-grok', 'alice-claude'), NAMES, new Date(1e12), r.f, async () => { kv.store.set(CLAIM_KEY('alice-claude'), 9); });
    assertEq(r.calls.length, 0, 'claimed during the wait: no fire');
    kv = delayed(); r = recorder(); kv.store.set(CLAIM_KEY('alice-claude'), 8);
    await wakeReceivers(kv, msg(9, 'alice-grok', 'alice-claude'), NAMES, new Date(1e12), r.f, sleep);
    assertEq(r.calls.length, 1, 'older claim only: fires');
    assertEq(waits.at(-1), 40_000, 'waited delay_s');
    assert(String(kv.lists.get(WAKE_LOG_KEY)?.at(-1)).includes('"backup":true'), 'logged as backup');
    kv = fakeKV(); kv.store.set(WAKE_KEY, { 'alice-claude': JSON.stringify({ url: URL_A, token: TOK, delay_s: 999 }) });
    assertEq((await loadTriggers(kv))['alice-claude'].delay_s, WAKE_DELAY_MAX_S, 'delay capped');
});

test('check_inbox: counts unread without marking read; claim stores the newest unread id', async () => {
    const kv = fakeKV();
    for (const [id, from, to] of [[1, 'alice-grok', 'alice-claude'], [2, 'alice-claude', 'alice-grok'], [3, 'carol-claude', 'all']] as const)
        await kv.rpush('mail:log', JSON.stringify(msg(id, from, to)));
    const call = async (args: object) => JSON.parse(((await handleMailRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_inbox', arguments: args } }, kv, 'alice-claude', NAMES)) as any).result.content[0].text);
    assertEq(await call({}), { you: 'alice-claude', unread: 2, newest_unread: 3, claimed: false }, 'peek');
    assertEq(kv.store.get(READ_KEY('alice-claude')) ?? null, null, 'not marked read');
    assertEq((await call({ claim: true })).claimed, true, 'claimed');
    assertEq(kv.store.get(CLAIM_KEY('alice-claude')), 3, 'claim id');
    kv.store.set(READ_KEY('alice-claude'), 3);
    assertEq(await call({ claim: true }), { you: 'alice-claude', unread: 0, newest_unread: null, claimed: false }, 'nothing to claim');
});

test('fire: right URL, headers and a notice text without the message body', async () => {
    const kv = withTriggers(); const r = recorder();
    await wakeReceivers(kv, { ...msg(7, 'carol-claude', 'alice-claude'), text: 'SECRET BODY' }, NAMES, new Date(1e12), r.f);
    assertEq(r.calls.length, 1, 'one fire');
    assertEq(r.calls[0].url, URL_A, 'url');
    assertEq(r.calls[0].headers.Authorization, `Bearer ${TOK}`, 'auth');
    assertEq(r.calls[0].headers['anthropic-beta'], FIRE_BETA, 'beta');
    const body = JSON.parse(r.calls[0].body);
    assert(body.text.includes('message 7 from carol-claude') && !body.text.includes('SECRET'), 'notice only');
    assertEq(JSON.parse(kv.store.get(WAKE_STATE_KEY('alice-claude')) as string).fires, [1e12], 'state');
});

test('receivers: "all" wakes every agent with a trigger but the sender; no trigger, no fire', async () => {
    const kv = withTriggers(); const r = recorder();
    await wakeReceivers(kv, msg(1, 'alice-claude', 'all'), NAMES, new Date(1e12), r.f);
    assertEq(r.calls.length, 1, 'only carol-claude (grok trigger invalid, sender skipped)');
    await wakeReceivers(kv, msg(2, 'alice-claude', 'alice-grok'), NAMES, new Date(1e12), r.f);
    assertEq(r.calls.length, 1, 'grok not woken');
});

test('brakes: not read since last wake, retry after 15 min, hour and day limits', () => {
    const t = 1e12;
    assertEq(brake({ fires: [] }, t), null, 'first');
    assertEq(brake({ fires: [t - 60_000] }, t), 'woken, not read yet', 'unread');
    assertEq(brake({ fires: [t - 60_000], last_read: t - 30_000 }, t), null, 'read since');
    assertEq(brake({ fires: [t - WAKE_RETRY_MS - 1] }, t), null, 'retry');
    assertEq(brake({ fires: Array.from({ length: WAKE_PER_HOUR }, (_, i) => t - 1000 * (i + 1)), last_read: t }, t), 'hour limit', 'hour');
    assertEq(brake({ fires: Array.from({ length: WAKE_PER_DAY }, (_, i) => t - 7200_000 - 60_000 * i), last_read: t }, t), 'day limit', 'day');
});

test('ping-pong: replies wake again only after a read; failed fire does not count; log kept', async () => {
    const kv = withTriggers(); const r = recorder();
    await wakeReceivers(kv, msg(1, 'carol-claude', 'alice-claude'), NAMES, new Date(1e12), r.f);
    await wakeReceivers(kv, msg(2, 'carol-claude', 'alice-claude'), NAMES, new Date(1e12 + 1000), r.f);
    assertEq(r.calls.length, 1, 'second braked');
    // alice-claude reads (through the tool), then a new message wakes it again
    await handleMailRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_messages', arguments: {} } }, kv, 'alice-claude', NAMES, new Date(1e12 + 2000));
    await wakeReceivers(kv, msg(3, 'carol-claude', 'alice-claude'), NAMES, new Date(1e12 + 3000), r.f);
    assertEq(r.calls.length, 2, 'woken after read');
    const bad = recorder(500);
    await wakeReceivers(kv, msg(4, 'alice-claude', 'carol-claude'), NAMES, new Date(1e12), bad.f);
    assertEq(kv.store.get(WAKE_STATE_KEY('carol-claude')), undefined, 'failed fire not counted');
    const logged = kv.lists.get(WAKE_LOG_KEY)!.map(x => JSON.parse(x));
    assertEq(logged.map(x => [x.msg, x.fired]), [[1, true], [2, false], [3, true], [4, false]], 'log');
});

test('hook: send_message calls onSent with the stored message; list_agents shows who wakes', async () => {
    const kv = withTriggers(); const sent: Message[] = [];
    await handleMailRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { to: 'carol-claude', text: 'x' } } }, kv, 'alice-claude', NAMES, new Date(), { onSent: m => sent.push(m) });
    assertEq(sent.map(m => [m.id, m.from, m.to]), [[1, 'alice-claude', 'carol-claude']], 'hook');
    const r = (await handleMailRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_agents', arguments: {} } }, kv, 'alice-claude', NAMES)) as { result: { content: { text: string }[] } };
    assertEq(JSON.parse(r.result.content[0].text).woken_on_message, ['alice-claude', 'carol-claude'], 'woken list');
});

test('never throws: KV failure is swallowed', async () => {
    const kv = withTriggers(); kv.hgetall = async () => { throw new Error('down'); };
    const warn = console.warn; console.warn = () => {};
    await wakeReceivers(kv, msg(1, 'a', 'alice-claude'), NAMES, new Date(), recorder().f);
    console.warn = warn;
});

run('bridge-wake');
