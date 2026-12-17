import test from 'node:test';
import assert from 'node:assert/strict';
import {parseBalance, parseUsage} from '../api.js';

test('parseBalance maps the current plan', () => {
    const d = parseBalance({
        included: {balance_usd: 12.5, allowance_usd: 50, period: {from: '2026-11-01T00:00:00Z', until: '2026-12-01T00:00:00Z'}},
        purchased: {balance_usd: 3},
    });
    assert.equal(d.creditsTotal, 50);
    assert.equal(d.creditsRemaining, 12.5);
    assert.equal(d.creditsUsed, 37.5);
    assert.equal(d.weekly, 0.75);
    assert.equal(d.purchased, 3);
    assert.equal(d.weeklyResetTs, Date.parse('2026-12-01T00:00:00Z') / 1000);
});

test('parseBalance exposes the billing period start', () => {
    const d = parseBalance({
        included: {balance_usd: 12.5, allowance_usd: 50, period: {from: '2026-11-21T00:00:00Z', until: '2026-12-21T00:00:00Z'}},
    });
    assert.equal(d.periodStartTs, Date.parse('2026-11-21T00:00:00Z') / 1000);
    assert.equal(parseBalance({included: {session: {remaining_percent: 80}}}).periodStartTs, null);
});

test('parseBalance maps legacy session/weekly percentages', () => {
    const d = parseBalance({
        included: {session: {remaining_percent: 80, resets_at: '2026-11-11T15:00:00Z'}, weekly: {remaining_percent: 40, resets_at: '2026-11-15T00:00:00Z'}},
        purchased: {balance_usd: 0},
    });
    assert.equal(d.hasSession, true);
    assert.ok(Math.abs(d.fiveHour - 0.2) < 1e-9);
    assert.ok(Math.abs(d.weekly - 0.6) < 1e-9);
});

test('parseBalance rejects unexpected payloads', () => {
    assert.equal(parseBalance({}), null);
    assert.equal(parseBalance(null), null);
});

test('parseUsage maps per-model groups and cost share', () => {
    const d = parseUsage({
        totals: {request_count: 3, usage_usd: 4, input_tokens: 10, cached_input_tokens: 5, output_tokens: 2, groups: [
            {model: 'a', request_count: 2, usage_usd: 3, input_tokens: 6, output_tokens: 1},
            {model: 'remainder', request_count: 1, usage_usd: 1, input_tokens: 4, output_tokens: 1},
        ]},
        buckets: [{request_count: 3, usage_usd: 4}],
    });
    assert.equal(d.models[0].name, 'a');
    assert.equal(d.models[0].tokens, 7);
    assert.equal(d.models[0].widthPct, 75);
    assert.equal(d.buckets.length, 1);
});

test('parseUsage handles legacy plans without groups', () => {
    const d = parseUsage({totals: {request_count: 5}});
    assert.deepEqual(d.models, []);
    assert.equal(parseUsage({}), null);
});

test('parseUsage rebuilds the billing period from the daily buckets', () => {
    const d = parseUsage({
        range: '30d',
        from: '2026-11-17T00:00:00Z',
        until: '2026-12-17T11:00:00Z',
        totals: {request_count: 9, usage_usd: 20, groups: [
            {model: 'old', request_count: 5, usage_usd: 15},
            {model: 'new', request_count: 4, usage_usd: 5},
        ]},
        buckets: [
            {from: '2026-11-18T00:00:00Z', until: '2026-11-19T00:00:00Z', groups: [
                {model: 'old', request_count: 5, usage_usd: 15, input_tokens: 1, output_tokens: 1},
            ]},
            {from: '2026-11-21T00:00:00Z', until: '2026-11-22T00:00:00Z', groups: [
                {model: 'new', request_count: 3, usage_usd: 4, input_tokens: 6, output_tokens: 1},
            ]},
            {from: '2026-11-22T00:00:00Z', until: '2026-11-23T00:00:00Z', groups: [
                {model: 'new', request_count: 1, usage_usd: 1, input_tokens: 4, output_tokens: 1},
            ]},
        ],
    }, Date.parse('2026-11-21T00:00:00Z') / 1000);
    assert.deepEqual(d.models.map(m => [m.name, m.requests, m.usd, m.tokens]), [['new', 4, 5, 12]]);
    assert.equal(d.models[0].widthPct, 100);
    assert.equal(d.since, Date.parse('2026-11-21T00:00:00Z') / 1000);
});

test('parseUsage falls back to the whole window when the period predates it', () => {
    const json = {
        range: '30d',
        from: '2026-11-17T00:00:00Z',
        totals: {request_count: 3, usage_usd: 4, groups: [{model: 'a', request_count: 3, usage_usd: 4}]},
        buckets: [{from: '2026-11-17T00:00:00Z', groups: [{model: 'a', request_count: 3, usage_usd: 4}]}],
    };
    assert.equal(parseUsage(json, Date.parse('2026-10-01T00:00:00Z') / 1000).since, null);
    assert.equal(parseUsage(json, null).since, null);
    assert.deepEqual(parseUsage(json, null).models.map(m => m.name), ['a']);
});

test('parseBalance rejects a credit payload without numbers', () => {
    assert.equal(parseBalance({included: {balance_usd: null, allowance_usd: 50}}), null);
    assert.equal(parseBalance({included: {}}), null);
});

test('parseBalance prefers credit fields over empty legacy objects', () => {
    const d = parseBalance({included: {session: {}, allowance_usd: 60, balance_usd: 20}});
    assert.equal(d.creditsTotal, 60);
    assert.equal(d.hasSession, false);
});
