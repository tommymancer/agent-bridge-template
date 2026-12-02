import { after, NextResponse } from 'next/server';
import { Redis } from '@upstash/redis';
import { agentForToken, canTalk, handleMailRpc, loadAgents, loadLimits, type Agent, type Limits, type MailHooks, type MailKV } from './bridge';
import { wakeReceivers } from './bridge-wake';

// HTTP side of agent-bridge (lib/bridge.ts), shared by /mcp (Bearer) and /mcp/<token>.

function kvClient(): MailKV | null {
    const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) return null;
    // Raw strings: the code parses JSON itself, and a token hash must never be read as a number.
    return new Redis({ url, token, automaticDeserialization: false }) as unknown as MailKV;
}

const noStore = { 'Cache-Control': 'no-store' };

// Agent list and contact limits cached 30 s per function instance: junk tokens do not hit KV on every call, and the
// 15 s poll of a local responder stays inside the Upstash free quota. A removed agent or a changed limit applies within 30 s.
let cache: { at: number; list: Agent[]; limits: Limits } | null = null;
async function agentsCached(kv: MailKV): Promise<{ list: Agent[]; limits: Limits }> {
    if (!cache || Date.now() - cache.at > 30_000) cache = { at: Date.now(), list: await loadAgents(kv), limits: await loadLimits(kv) };
    return cache;
}

export async function serveMail(request: Request, token: string | null): Promise<NextResponse> {
    if (!token || token.length < 32) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: { ...noStore, 'WWW-Authenticate': 'Bearer' } });
    const kv = kvClient();
    if (!kv) return NextResponse.json({ error: 'KV not configured' }, { status: 500, headers: noStore });
    const { list, limits } = await agentsCached(kv);
    const me = agentForToken(token, list);
    if (!me) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: { ...noStore, 'WWW-Authenticate': 'Bearer' } });
    const names = list.map(a => a.name);
    const hooks: MailHooks = { onSent: m => after(() => wakeReceivers(kv, m, names.filter(n => canTalk(limits, m.from, n)))) }; // after the answer: the sender does not wait
    const text = await request.text();
    if (text.length > 64 * 1024) return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'body too large' } }, { status: 413, headers: noStore });
    let body: unknown;
    try { body = JSON.parse(text); } catch {
        return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400, headers: noStore });
    }
    if (Array.isArray(body)) {
        if (body.length === 0 || body.length > 20) return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, { status: 400, headers: noStore });
        const answers = [];
        for (const m of body) { const a = await handleMailRpc(m, kv, me, names, new Date(), hooks, limits); if (a) answers.push(a); } // in order: sends get rising ids
        return answers.length ? NextResponse.json(answers, { headers: noStore }) : new NextResponse(null, { status: 202, headers: noStore });
    }
    const answer = await handleMailRpc(body, kv, me, names, new Date(), hooks, limits);
    return answer ? NextResponse.json(answer, { headers: noStore }) : new NextResponse(null, { status: 202, headers: noStore });
}

// No server-initiated stream and no session to end.
export const notAllowed = () => new NextResponse(null, { status: 405, headers: { ...noStore, Allow: 'POST' } });
