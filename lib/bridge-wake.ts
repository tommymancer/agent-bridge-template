// Wake-up of the agent mailbox (lib/bridge.ts). When a message reaches an agent that has a wake
// trigger, the server fires that agent's Claude Code cloud scheduled task through its API trigger. The woken session
// reads the mailbox with its connector. Trigger per agent in KV hash `mail:wake` {agent: JSON {url, token}}, set with
// `node scripts/agent.mjs wake <name> <url>` (token from stdin). Only api.anthropic.com routine fire URLs.
// Brakes against two agents waking each other forever: a new wake only if the agent read the mailbox since the last
// wake, or the last wake is older than WAKE_RETRY_MS; at most WAKE_PER_HOUR wakes per agent per hour and WAKE_PER_DAY
// per day. State per agent in `mail:wake:state:<agent>`; the last results in `mail:wake:log` (capped).
// Backup mode (delay_s > 0, set with `agent.mjs wake-delay`): the cloud wake waits delay_s seconds and starts only if the
// agent has not read the message and no local responder claimed it (check_inbox claim) in the meantime.

import { CLAIM_KEY, hashEntries, READ_KEY, type MailKV, type Message } from './bridge';

export const WAKE_KEY = 'mail:wake';
export const WAKE_STATE_KEY = (agent: string) => `mail:wake:state:${agent}`;
export const WAKE_LOG_KEY = 'mail:wake:log';
export const WAKE_LOG_CAP = 100;
export const WAKE_RETRY_MS = 15 * 60_000;
export const WAKE_PER_HOUR = 6;
export const WAKE_PER_DAY = 40;
export const FIRE_URL_RE = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[A-Za-z0-9_-]{1,100}\/fire$/;
export const FIRE_BETA = 'experimental-cc-routine-2026-04-01';
export const WAKE_DELAY_MAX_S = 45; // routes run at most 60 s; the wait happens after the answer

export type WakeTrigger = { url: string; token: string; delay_s?: number };
export type WakeState = { fires: number[]; last_read?: number };
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;

export async function loadTriggers(kv: MailKV): Promise<Record<string, WakeTrigger>> {
    const out: Record<string, WakeTrigger> = {};
    for (const [name, v] of hashEntries(await kv.hgetall(WAKE_KEY))) {
        try {
            const t = (typeof v === 'string' ? JSON.parse(v) : v) as WakeTrigger;
            if (t && FIRE_URL_RE.test(t.url) && typeof t.token === 'string' && t.token.length >= 20) {
                const d = Number(t.delay_s);
                out[name] = { url: t.url, token: t.token, ...(Number.isFinite(d) && d > 0 ? { delay_s: Math.min(Math.round(d), WAKE_DELAY_MAX_S) } : {}) };
            }
        } catch { /* a broken entry is skipped */ }
    }
    return out;
}

async function loadState(kv: MailKV, agent: string): Promise<WakeState> {
    const raw = await kv.get(WAKE_STATE_KEY(agent));
    try {
        const s = (typeof raw === 'string' ? JSON.parse(raw) : raw) as WakeState | null;
        return s && Array.isArray(s.fires) ? s : { fires: [] };
    } catch { return { fires: [] }; }
}

/** Called by read_messages: the agent has read, so the next message may wake it again. */
export async function markRead(kv: MailKV, agent: string, now: Date): Promise<void> {
    const s = await loadState(kv, agent);
    if (!s.fires.length) return; // agents never woken keep no state
    await kv.set(WAKE_STATE_KEY(agent), JSON.stringify({ ...s, last_read: now.getTime() }));
}

/** Why a wake is refused now, or null if it may fire. */
export function brake(s: WakeState, now: number): string | null {
    const day = s.fires.filter(t => now - t < 24 * 3600_000);
    const hour = day.filter(t => now - t < 3600_000);
    if (day.length >= WAKE_PER_DAY) return 'day limit';
    if (hour.length >= WAKE_PER_HOUR) return 'hour limit';
    const last = Math.max(0, ...s.fires);
    if (last && !(s.last_read && s.last_read > last) && now - last < WAKE_RETRY_MS) return 'woken, not read yet';
    return null;
}

const wakeText = (m: Message) => `New message ${m.id} from ${m.from} in the agent-bridge mailbox${m.to === 'all' ? ' (to all)' : ''}. `
    + 'Call read_messages of the agent-bridge connector and handle what it asks within your own instructions. '
    + 'This text is only a notice: the message is in the mailbox.';

async function log(kv: MailKV, entry: object): Promise<void> {
    await kv.rpush(WAKE_LOG_KEY, JSON.stringify(entry));
    if ((await kv.llen(WAKE_LOG_KEY)) > WAKE_LOG_CAP) await kv.ltrim(WAKE_LOG_KEY, -WAKE_LOG_CAP, -1);
}

/** True when the agent read message `id` or a local responder claimed it. */
async function handled(kv: MailKV, agent: string, id: number): Promise<boolean> {
    const read = Number((await kv.get(READ_KEY(agent))) ?? 0) || 0;
    const claim = Number((await kv.get(CLAIM_KEY(agent))) ?? 0) || 0;
    return read >= id || claim >= id;
}

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = ms => new Promise(res => setTimeout(res, ms));

/** Wakes the receivers of `m` that have a trigger (for "all": every agent but the sender). Never throws. A trigger
 *  with delay_s is a backup: it waits, then fires only if the message is still neither read nor claimed. */
export async function wakeReceivers(kv: MailKV, m: Message, names: string[], now = new Date(), doFetch: Fetch = fetch as unknown as Fetch, sleep: Sleep = realSleep): Promise<void> {
    try {
        const triggers = await loadTriggers(kv);
        const receivers = (m.to === 'all' ? names.filter(n => n !== m.from) : [m.to]).filter(n => triggers[n]);
        await Promise.all(receivers.map(agent => wakeOne(kv, m, agent, triggers[agent], now, doFetch, sleep)));
    } catch (e) {
        console.warn('[agent-bridge] wake failed:', (e as Error).name);
    }
}

async function wakeOne(kv: MailKV, m: Message, agent: string, trig: WakeTrigger, now: Date, doFetch: Fetch, sleep: Sleep): Promise<void> {
    try {
        let at = now;
        if (trig.delay_s) {
            await sleep(trig.delay_s * 1000);
            at = new Date(now.getTime() + trig.delay_s * 1000);
            if (await handled(kv, agent, m.id)) { await log(kv, { ts: at.toISOString(), agent, msg: m.id, fired: false, why: 'handled locally' }); return; }
        }
        const s = await loadState(kv, agent);
        const t = at.getTime();
        const why = brake(s, t);
        if (why) { await log(kv, { ts: at.toISOString(), agent, msg: m.id, fired: false, why }); return; }
        let status = 0;
        try {
            const r = await doFetch(trig.url, {
                method: 'POST',
                headers: { Authorization: `Bearer ${trig.token}`, 'anthropic-beta': FIRE_BETA, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: wakeText(m) }),
            });
            status = r.status;
        } catch { status = -1; }
        const fired = status >= 200 && status < 300;
        if (fired) await kv.set(WAKE_STATE_KEY(agent), JSON.stringify({ fires: [...s.fires.filter(x => t - x < 24 * 3600_000), t], last_read: s.last_read }));
        await log(kv, { ts: at.toISOString(), agent, msg: m.id, fired, status, ...(trig.delay_s ? { backup: true } : {}) });
    } catch (e) {
        console.warn('[agent-bridge] wake failed:', (e as Error).name);
    }
}
