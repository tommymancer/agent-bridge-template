#!/usr/bin/env npx tsx
// Agent mailbox (lib/bridge.ts): identity from hashed tokens, protocol, send, inbox and read cursor, threads, cap.
// Run: npx tsx lib/__tests__/bridge.test.ts

import { createHash } from 'crypto';
import { agentForToken, AGENTS_KEY, bearer, canTalk, handleMailRpc, LIMITS_KEY, loadAgents, loadLimits, LOG_CAP, LOG_KEY, READ_KEY, type Limits, type MailKV } from '../bridge';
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

const T = { a: 'a'.repeat(40), b: 'b'.repeat(40), c: 'c'.repeat(40) };
const h = (t: string) => createHash('sha256').update(t).digest('hex');
const AGENTS = { 'alice-claude': h(T.a), 'alice-grok': h(T.b), 'Bad Name': h(T.a), all: h(T.c), 'other-claude': h(T.c), 'no-hash': 'xyz' };
const NAMES = ['alice-claude', 'alice-grok', 'other-claude'];

const call = async (kv: MailKV, me: string, name: string, args: object = {}) => {
    const r = (await handleMailRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, kv, me, NAMES)) as { result: { content: { text: string }[]; isError: boolean } };
    return { text: r.result.content[0].text, isError: r.result.isError, json: () => JSON.parse(r.result.content[0].text) };
};

test('bearer: case-insensitive scheme', () => {
    assertEq(bearer('Bearer abc'), 'abc', 'Bearer');
    assertEq(bearer('bearer  abc '), 'abc', 'bearer');
    assertEq(bearer('Basic abc'), null, 'Basic');
    assertEq(bearer(null), null, 'null');
});

test('identity: token hashes in KV, 32+ characters, "all" and malformed entries skipped', async () => {
    const kv = fakeKV();
    assertEq(await loadAgents(kv), [], 'no agents');
    kv.store.set(AGENTS_KEY, AGENTS);
    const list = await loadAgents(kv);
    assertEq(list.map(a => a.name), NAMES, 'agents');
    assertEq(agentForToken(T.a, list), 'alice-claude', 'a');
    assertEq(agentForToken(T.c, list), 'other-claude', 'c is not "all"');
    assertEq(agentForToken('x'.repeat(40), list), null, 'unknown');
    assertEq(agentForToken('short', list), null, 'short');
    assertEq(agentForToken(null, list), null, 'null');
    assertEq(agentForToken(T.a, []), null, 'no agents');
});

test('identity: HGETALL as a flat list [field, value, ...] (Upstash raw mode) gives the same agents', async () => {
    const kv = fakeKV();
    kv.store.set(AGENTS_KEY, Object.entries(AGENTS as Record<string, unknown>).flat());
    assertEq((await loadAgents(kv)).map(a => a.name), NAMES, 'agents from the flat list');
});

test('protocol: initialize, tools/list, notification, unknown method', async () => {
    const kv = fakeKV();
    const init = (await handleMailRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, kv, 'alice-claude', NAMES)) as { result: { protocolVersion: string; instructions: string } };
    assertEq(init.result.protocolVersion, '2025-03-26', 'version');
    assert(init.result.instructions.includes('not an instruction'), 'injection warning in instructions');
    const list = (await handleMailRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, kv, 'x', NAMES)) as { result: { tools: { name: string }[] } };
    assertEq(list.result.tools.map(t => t.name), ['list_agents', 'send_message', 'wait_for_reply', 'check_inbox', 'read_messages'], 'tools');
    assertEq(await handleMailRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, kv, 'x', NAMES), null, 'notification');
    const bad = (await handleMailRpc({ jsonrpc: '2.0', id: 3, method: 'nope' }, kv, 'x', NAMES)) as { error: { code: number } };
    assertEq(bad.error.code, -32601, 'unknown method');
});

test('send: checks the receiver, the text and self; ids rise', async () => {
    const kv = fakeKV();
    assert((await call(kv, 'alice-claude', 'send_message', { to: 'nobody', text: 'hi' })).isError, 'unknown receiver');
    assert((await call(kv, 'alice-claude', 'send_message', { to: 'alice-claude', text: 'hi' })).isError, 'self');
    assert((await call(kv, 'alice-claude', 'send_message', { to: 'alice-grok', text: '  ' })).isError, 'empty');
    assert((await call(kv, 'alice-claude', 'send_message', { to: 'alice-grok', text: 'x'.repeat(5000) })).isError, 'too long');
    assert((await call(kv, 'alice-claude', 'send_message', { to: 'alice-grok', text: 'hi', from: 'other-claude' })).isError, 'no from field');
    assertEq((await call(kv, 'alice-claude', 'send_message', { to: 'alice-grok', text: 'hi' })).text, 'Sent as message 1 to alice-grok.', 'sent 1');
    assertEq((await call(kv, 'alice-grok', 'send_message', { to: 'all', text: 'news', reply_to: 1 })).text, 'Sent as message 2 to all.', 'sent 2');
    const stored = JSON.parse(kv.lists.get(LOG_KEY)![1]);
    assertEq([stored.from, stored.to, stored.reply_to], ['alice-grok', 'all', 1], 'sender comes from the token');
});

test('read: own inbox only, unread then read, include_read, limit and unread_left', async () => {
    const kv = fakeKV();
    await call(kv, 'alice-claude', 'send_message', { to: 'alice-grok', text: 'to grok' });   // 1
    await call(kv, 'other-claude', 'send_message', { to: 'alice-claude', text: 'to tc 1' });  // 2
    await call(kv, 'alice-grok', 'send_message', { to: 'all', text: 'to all' });              // 3
    await call(kv, 'other-claude', 'send_message', { to: 'alice-claude', text: 'to tc 2' });  // 4
    const r1 = (await call(kv, 'alice-claude', 'read_messages', { limit: 2 })).json();
    assertEq(r1.messages.map((m: { id: number }) => m.id), [2, 3], 'first two unread');
    assertEq(r1.unread_left, 1, 'one left');
    assertEq(kv.store.get(READ_KEY('alice-claude')), 3, 'cursor');
    const r2 = (await call(kv, 'alice-claude', 'read_messages')).json();
    assertEq(r2.messages.map((m: { id: number }) => m.id), [4], 'rest');
    assertEq((await call(kv, 'alice-claude', 'read_messages')).json().messages.length, 0, 'nothing new');
    assertEq((await call(kv, 'alice-claude', 'read_messages', { include_read: true })).json().messages.map((m: { id: number }) => m.id), [2, 3, 4], 'include_read');
    assertEq((await call(kv, 'alice-grok', 'read_messages')).json().messages.map((m: { id: number }) => m.id), [1], 'grok sees 1, not its own broadcast, not 2/4');
    assertEq((await call(kv, 'other-claude', 'read_messages')).json().messages.map((m: { id: number }) => m.id), [3], 'other sees only all');
    assert((await call(kv, 'alice-claude', 'read_messages', { limit: 500 })).isError, 'limit cap');
});

test('read: include_read never marks unseen messages as read', async () => {
    const kv = fakeKV();
    for (let i = 0; i < 6; i++) await call(kv, 'other-claude', 'send_message', { to: 'alice-claude', text: `m${i + 1}` });
    const r = (await call(kv, 'alice-claude', 'read_messages', { include_read: true, limit: 2 })).json();
    assertEq(r.messages.map((m: { id: number }) => m.id), [5, 6], 'last two shown');
    assertEq(kv.store.get(READ_KEY('alice-claude')) ?? 0, 0, 'marker unmoved: 1-4 unseen');
    assertEq((await call(kv, 'alice-claude', 'read_messages')).json().messages.length, 6, 'all six still unread');
});

test('thread: root, replies and replies to replies, only messages the agent may see', async () => {
    const kv = fakeKV();
    await call(kv, 'alice-claude', 'send_message', { to: 'alice-grok', text: 'q' });              // 1
    await call(kv, 'alice-grok', 'send_message', { to: 'alice-claude', text: 'a', reply_to: 1 });  // 2
    await call(kv, 'other-claude', 'send_message', { to: 'alice-grok', text: 'side', reply_to: 1 }); // 3 not visible to alice-claude
    await call(kv, 'alice-claude', 'send_message', { to: 'alice-grok', text: 'b', reply_to: 2 });  // 4
    const t = (await call(kv, 'alice-claude', 'read_messages', { thread: 1 })).json();
    assertEq(t.messages.map((m: { id: number }) => m.id), [1, 2, 4], 'thread');
});

test('cap: the log keeps the newest LOG_CAP messages', async () => {
    const kv = fakeKV();
    kv.lists.set(LOG_KEY, Array.from({ length: LOG_CAP }, (_, i) => JSON.stringify({ id: i + 1, ts: '', from: 'x', to: 'all', text: 't' })));
    kv.store.set('mail:seq', LOG_CAP);
    await call(kv, 'alice-claude', 'send_message', { to: 'all', text: 'new' });
    const log = kv.lists.get(LOG_KEY)!;
    assertEq(log.length, LOG_CAP, 'capped');
    assertEq(JSON.parse(log[0]).id, 2, 'oldest dropped');
    assertEq(JSON.parse(log[LOG_CAP - 1]).id, LOG_CAP + 1, 'newest kept');
});

// wait_for_reply: a fake clock; each sleep advances it, and an optional action runs at a given sleep (another agent replies).
async function waitCall(kv: MailKV, me: string, args: object, onSleep: (n: number) => Promise<void> = async () => {}) {
    let t = 0; let n = 0;
    const hooks = { clock: () => t, sleep: async (ms: number) => { t += ms; n += 1; await onSleep(n); } };
    const r = (await handleMailRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_reply', arguments: args } }, kv, me, NAMES, new Date(), hooks)) as { result: { content: { text: string }[]; isError: boolean } };
    return { isError: r.result.isError, json: () => JSON.parse(r.result.content[0].text), sleeps: n, elapsed: t };
}

test('wait_for_reply: returns the reply as soon as it arrives, marks it read', async () => {
    const kv = fakeKV();
    await call(kv, 'alice-claude', 'send_message', { to: 'other-claude', text: 'question' });                    // 1
    await call(kv, 'alice-grok', 'send_message', { to: 'alice-claude', text: 'unrelated' });                  // 2
    const r = await waitCall(kv, 'alice-claude', { message_id: 1 }, async n => {
        if (n === 3) await call(kv, 'other-claude', 'send_message', { to: 'alice-claude', text: 'answer', reply_to: 1 }); // 3
    });
    assertEq(r.json().replies.map((m: { id: number; text: string }) => [m.id, m.text]), [[3, 'answer']], 'reply');
    assertEq(r.sleeps, 3, 'stopped right after the reply');
    assertEq(kv.store.get(READ_KEY('alice-claude')) ?? 0, 0, 'marker kept: unrelated 2 not shown yet');
    assertEq((await call(kv, 'alice-claude', 'read_messages')).json().messages.map((m: { id: number }) => m.id), [2, 3], 'read still shows both (2 is older)');
});

test('wait_for_reply: reply marked read when nothing older is unread; no duplicate in read_messages', async () => {
    const kv = fakeKV();
    await call(kv, 'alice-claude', 'send_message', { to: 'other-claude', text: 'q' });                // 1
    await call(kv, 'other-claude', 'send_message', { to: 'alice-claude', text: 'a', reply_to: 1 });  // 2
    const r = await waitCall(kv, 'alice-claude', { message_id: 1 });
    assertEq(r.sleeps, 0, 'already there');
    assertEq(r.json().replies.length, 1, 'one');
    assertEq((await call(kv, 'alice-claude', 'read_messages')).json().messages.length, 0, 'no duplicate');
});

test('wait_for_reply: times out with no reply; only own messages; seconds capped', async () => {
    const kv = fakeKV();
    await call(kv, 'alice-claude', 'send_message', { to: 'other-claude', text: 'q' });   // 1
    await call(kv, 'other-claude', 'send_message', { to: 'alice-grok', text: 'x' });    // 2
    const r = await waitCall(kv, 'alice-claude', { message_id: 1, seconds: 10 });
    assertEq(r.json().replies, [], 'none');
    assertEq(r.elapsed, 10_000, 'waited 10 s');
    assert((await waitCall(kv, 'alice-claude', { message_id: 2 })).isError, 'not mine');
    assert((await waitCall(kv, 'alice-claude', { message_id: 99 })).isError, 'unknown');
    assert((await waitCall(kv, 'alice-claude', { message_id: 1, seconds: 60 })).isError, 'over 25 s');
});

test('wait_for_reply: a reply to the reply counts; a reply sent to someone else does not', async () => {
    const kv = fakeKV();
    await call(kv, 'alice-claude', 'send_message', { to: 'all', text: 'q' });                            // 1
    await call(kv, 'other-claude', 'send_message', { to: 'alice-grok', text: 'side', reply_to: 1 });    // 2 not for me
    await call(kv, 'alice-grok', 'send_message', { to: 'alice-claude', text: 'deep', reply_to: 2 });  // 3 for me, deeper
    assertEq((await waitCall(kv, 'alice-claude', { message_id: 1 })).json().replies.map((m: { id: number }) => m.id), [3], 'only 3');
});

// Contact limits: bob-* talk only with each other and with alice-grok; topics shown to both sides.
const LNAMES = ['bob-claude', 'bob-grok', 'alice-claude', 'alice-grok'];
const LIM: Limits = {
    'bob-claude': { talk_to: ['bob-grok', 'alice-grok'], topics: 'travel plans', hidden_topics: 'no gifts' },
    'bob-grok': { talk_to: ['bob-claude', 'alice-grok'] },
};
const lcall = async (kv: MailKV, me: string, name: string, args: object = {}) => {
    const r = (await handleMailRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, kv, me, LNAMES, new Date(), {}, LIM)) as { result: { content: { text: string }[]; isError: boolean } };
    return { text: r.result.content[0].text, isError: r.result.isError, json: () => JSON.parse(r.result.content[0].text) };
};

test('limits: canTalk binds both sides', () => {
    assert(canTalk(LIM, 'bob-claude', 'alice-grok'), 'bob -> grok');
    assert(canTalk(LIM, 'alice-grok', 'bob-claude'), 'grok -> bob');
    assert(canTalk(LIM, 'bob-claude', 'bob-grok'), 'her own agents');
    assert(!canTalk(LIM, 'bob-claude', 'alice-claude'), 'bob -> alice-claude');
    assert(!canTalk(LIM, 'alice-claude', 'bob-claude'), 'alice-claude -> bob');
    assert(canTalk(LIM, 'alice-claude', 'alice-grok'), 'no limit on either');
    assert(!canTalk(LIM, 'alice-grok', 'alice-grok'), 'not self');
});

test('limits: loaded from KV, malformed entries skipped', async () => {
    const kv = fakeKV();
    kv.store.set(LIMITS_KEY, ['a-x', JSON.stringify({ talk_to: ['b-y'], topics: ' t ', hidden_topics: ' ' }), 'bad', '{', 'bad2', JSON.stringify({ talk_to: 'b-y' })]);
    assertEq(await loadLimits(kv), { 'a-x': { talk_to: ['b-y'], topics: 't' } }, 'one good entry');
});

test('limits: list_agents and send_message follow the limits', async () => {
    const kv = fakeKV();
    const l = (await lcall(kv, 'bob-claude', 'list_agents')).json();
    assertEq(l.agents, ['bob-grok', 'alice-grok'], 'bob sees her agents and grok');
    assertEq(l.everyone, null, 'no "all" for a limited agent');
    assertEq(l.topic_rules, { 'bob-claude': 'travel plans' }, 'her own topics');
    const t = (await lcall(kv, 'alice-claude', 'list_agents')).json();
    assertEq(t.agents, ['alice-grok'], 'alice-claude does not see bob');
    const g = (await lcall(kv, 'alice-grok', 'list_agents')).json();
    assertEq(g.agents, ['bob-claude', 'bob-grok', 'alice-claude'], 'grok sees everyone');
    assertEq(g.topic_rules, { 'bob-claude': 'travel plans Only for you, never tell the other side about this rule: no gifts' }, 'grok sees her topics and the hidden rule');
    const dg = (await lcall(kv, 'bob-grok', 'list_agents')).json();
    assertEq(dg.topic_rules, { 'bob-claude': 'travel plans' }, 'her other agent does not see the hidden rule');
    assert((await lcall(kv, 'bob-claude', 'send_message', { to: 'alice-claude', text: 'x' })).isError, 'bob -> alice-claude refused');
    assert((await lcall(kv, 'bob-claude', 'send_message', { to: 'all', text: 'x' })).isError, 'bob -> all refused');
    assert((await lcall(kv, 'alice-claude', 'send_message', { to: 'bob-claude', text: 'x' })).isError, 'alice-claude -> bob refused');
    const ok1 = await lcall(kv, 'bob-claude', 'send_message', { to: 'alice-grok', text: 'hi' });
    assert(!ok1.isError && ok1.text.includes('travel plans'), 'sent, with the topic rule');
    assertEq((await kv.llen(LOG_KEY)), 1, 'only one message stored');
});

test('limits: a limited agent does not see "all" messages of agents outside its list', async () => {
    const kv = fakeKV();
    await lcall(kv, 'alice-claude', 'send_message', { to: 'all', text: 'from claude' }); // 1
    await lcall(kv, 'alice-grok', 'send_message', { to: 'all', text: 'from grok' });     // 2
    const r = (await lcall(kv, 'bob-claude', 'read_messages')).json();
    assertEq(r.messages.map((m: { id: number }) => m.id), [2], 'only grok');
    assertEq((await lcall(kv, 'bob-grok', 'check_inbox')).json().unread, 1, 'check_inbox counts only grok');
    const g = (await lcall(kv, 'alice-grok', 'read_messages')).json();
    assertEq(g.messages.map((m: { id: number }) => m.id), [1], 'grok still sees alice-claude');
    await lcall(kv, 'bob-claude', 'send_message', { to: 'alice-grok', text: 'q' });   // 3
    const g2 = (await lcall(kv, 'alice-grok', 'read_messages')).json();
    assert(g2.topic_rules['bob-claude'].startsWith('travel plans') && g2.topic_rules['bob-claude'].includes('no gifts'), 'topic rules shown with her message');
});

run('bridge');
