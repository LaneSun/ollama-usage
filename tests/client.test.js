// Exercise real libsoup requests and GLib timers against an isolated server.
// All API keys below are synthetic. No Ollama account is contacted.
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import System from 'system';
import {UsageClient} from '../client.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

async function until(predicate, message, timeout = 7000) {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeout)
            throw new Error(`Timed out: ${message}`);
        await sleep(20);
    }
}

const legacy = '{"included":{"session":{"remaining_percent":75,"resets_at":"2026-11-11T15:00:00Z"},"weekly":{"remaining_percent":75,"resets_at":"2026-11-15T00:00:00Z"}},"purchased":{"balance_usd":0}}';
const credits = '{"included":{"balance_usd":57.67,"allowance_usd":60,"period":{"from":"2026-11-21T00:00:00Z","until":"2026-12-01T00:00:00Z"}},"purchased":{"balance_usd":0}}';
// Two buckets: one before the billing period above, one inside it.
const usageWindow = JSON.stringify({
    range: '30d', from: '2026-11-17T00:00:00Z', until: '2026-12-01T00:00:00Z',
    totals: {request_count: 9, usage_usd: 9, groups: [
        {model: 'before', request_count: 5, usage_usd: 5},
        {model: 'inside', request_count: 4, usage_usd: 4},
    ]},
    buckets: [
        {from: '2026-11-18T00:00:00Z', groups: [{model: 'before', request_count: 5, usage_usd: 5}]},
        {from: '2026-11-21T00:00:00Z', groups: [{model: 'inside', request_count: 4, usage_usd: 4}]},
    ],
});
const server = new Soup.Server();
const requests = new Map();
const clients = [];
let failA = false;
let redirected = false;
server.add_handler(null, (_server, message, path) => {
    const cookie = (message.get_request_headers().get_one('Authorization') ?? '').replace('Bearer ', '');
    const key = `${path}:${cookie}`;
    requests.set(key, (requests.get(key) ?? 0) + 1);
    if (path === '/redirect-target')
        redirected = true;
    if (path === '/auth') {
        message.set_status(302, null);
        message.get_response_headers().append('Location', '/redirect-target');
        return;
    }
    if (path === '/format') {
        message.set_status(200, null);
        message.set_response('text/html', Soup.MemoryUse.COPY, '<h1>Sign in</h1>');
        return;
    }
    if (path === '/usage') {
        message.set_status(200, null);
        message.set_response('application/json', Soup.MemoryUse.COPY, usageWindow);
        return;
    }
    if (path === '/watchdog' && requests.get(key) === 1) {
        message.pause();
        return;
    }
    message.set_status(failA && cookie === 'a' ? 503 : 200, null);
    message.set_response('application/json', Soup.MemoryUse.COPY, cookie === 'b' ? credits : legacy);
    if (path === '/slow') {
        message.pause();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            message.unpause();
            return GLib.SOURCE_REMOVE;
        });
    }
});
server.listen_local(0, 0);
const base = server.get_uris()[0].to_string().replace(/\/$/, '');

function client(cookie, path = '/settings', options = {}) {
    const updates = [];
    const instance = new UsageClient(cookie, (data, error) => updates.push({data, error}), {url: base + path, ...options});
    clients.push(instance);
    return {instance, updates};
}

async function run() {
    const a = client('a');
    const b = client('b');
    a.instance.refresh();
    b.instance.refresh();
    await until(() => a.updates.length && b.updates.length, 'two independent accounts');
    assert(a.instance.data.weekly === 0.25 && a.instance.data.hasSession, 'legacy account data');
    assert(b.instance.data.creditsUsed === 2.33 && !b.instance.data.hasSession, 'credit account data');
    assert(requests.get('/settings:a') === 1 && requests.get('/settings:b') === 1, 'each account sends its own bearer token');
    print('PASS: independent keys, caches and pricing formats');

    failA = true;
    a.instance.refresh();
    b.instance.refresh();
    await until(() => a.updates.length === 2 && b.updates.length === 2, 'cached failure');
    assert(a.instance.data.weekly === 0.25 && a.instance.error === 'network', 'cached data must be marked stale');
    assert(b.instance.error === null, 'one account failure must not affect another');
    a.instance.destroy();
    clients.splice(clients.indexOf(a.instance), 1);
    await sleep(2200);
    assert(requests.get('/settings:a') === 2, 'destroy must cancel pending retries');
    print('PASS: HTTP errors retain visibly stale data; disposal cancels retries');

    const auth = client('auth', '/auth');
    const format = client('format', '/format');
    const missing = client('');
    auth.instance.refresh();
    format.instance.refresh();
    missing.instance.refresh();
    await until(() => auth.updates.length && format.updates.length, 'auth and page errors');
    assert(auth.instance.error === 'auth' && !redirected, 'credentials must not follow redirects');
    assert(format.instance.error === 'format', 'login HTML is not valid usage');
    assert(missing.instance.error === 'key', 'missing key is actionable');
    assert(!requests.has('/settings:'), 'missing key must not make a request');
    print('PASS: redirect, invalid-payload and missing-key handling');

    const slow = client('slow', '/slow');
    slow.instance.refresh();
    slow.instance.refresh();
    await until(() => slow.updates.length, 'slow request');
    assert(requests.get('/slow:slow') === 1, 'overlapping refresh must coalesce');
    const removed = client('removed', '/slow');
    removed.instance.refresh();
    await until(() => requests.has('/slow:removed'), 'request before removing account');
    removed.instance.destroy();
    clients.splice(clients.indexOf(removed.instance), 1);
    await sleep(500);
    assert(removed.updates.length === 0, 'late callbacks must not update a removed account');
    print('PASS: slow requests survive polling; removed accounts ignore late callbacks');

    const watchdog = client('watchdog', '/watchdog', {watchdogSeconds: 1});
    watchdog.instance.refresh();
    await until(() => watchdog.instance.data !== null, 'watchdog recovery');
    assert(watchdog.updates.length === 2 && watchdog.updates[0].error === 'network' && watchdog.instance.error === null,
        'watchdog failure must retry once and publish a fresh success');
    assert(requests.get('/watchdog:watchdog') === 2, 'cancelled callbacks must not spawn duplicate retries');
    print('PASS: watchdog cancellation and recovery without duplicate requests');

    const reportUrl = base + '/usage';
    const billing = client('b', '/settings', {reportUrl, billing: true});
    const rolling = client('b', '/settings', {reportUrl});
    billing.instance.refresh();
    rolling.instance.refresh();
    await until(() => billing.instance.data?.since && rolling.instance.data?.models.length, 'model breakdowns');
    assert(billing.instance.data.models.map(m => m.name).join() === 'inside',
        'billing mode sums only the buckets inside the period');
    assert(rolling.instance.data.models.map(m => m.name).sort().join() === 'before,inside',
        'rolling modes keep the whole window');
    assert(billing.instance.data.since === Date.parse('2026-11-21T00:00:00Z') / 1000, 'billing mode reports the period start');
    assert(rolling.instance.data.since === null, 'rolling modes report no period');
    print('PASS: billing period and rolling windows select different buckets');
}

const loop = new GLib.MainLoop(null, false);
let failed = false;
run().catch(error => {
    console.error(error);
    failed = true;
}).finally(() => {
    for (const instance of clients)
        instance.destroy();
    server.disconnect();
    loop.quit();
});
loop.run();
System.exit(failed ? 1 : 0);
