const round = value => Math.round(value * 100) / 100;
const seconds = iso => Math.floor(Date.parse(iso) / 1000) || 0;

// Maps GET /api/balance onto the shape the panel already renders.
export function parseBalance(json) {
    const included = json?.included;
    if (!included)
        return null;
    const data = {
        found: true, creditsCurrency: '$', weekly: 0, fiveHour: 0, hasSession: false,
        purchased: json.purchased?.balance_usd ?? 0, models: [], periodStartTs: null,
    };
    const hasCredits = Number.isFinite(included.allowance_usd) && Number.isFinite(included.balance_usd);
    if (!hasCredits && (included.session || included.weekly)) {
        data.hasSession = !!included.session;
        data.fiveHour = 1 - (included.session?.remaining_percent ?? 100) / 100;
        data.sessionResetTs = seconds(included.session?.resets_at);
        data.weekly = 1 - (included.weekly?.remaining_percent ?? 100) / 100;
        data.weeklyResetTs = seconds(included.weekly?.resets_at);
        return data;
    }
    if (!hasCredits)
        return null;
    data.creditsTotal = included.allowance_usd;
    data.creditsRemaining = included.balance_usd;
    data.creditsUsed = Math.max(0, round(included.allowance_usd - included.balance_usd));
    data.weekly = included.allowance_usd > 0 ? Math.min(1, data.creditsUsed / included.allowance_usd) : 0;
    data.weeklyResetTs = seconds(included.period?.until);
    data.periodStartTs = seconds(included.period?.from) || null;
    return data;
}

// Sums the per-model groups of the buckets inside the billing period.
function periodGroups(buckets, since) {
    const byModel = new Map();
    for (const bucket of buckets ?? []) {
        if (seconds(bucket.from) < since)
            continue;
        for (const group of bucket.groups ?? []) {
            const entry = byModel.get(group.model) ??
                {model: group.model, request_count: 0, usage_usd: 0, input_tokens: 0, output_tokens: 0};
            entry.request_count += group.request_count ?? 0;
            entry.usage_usd += group.usage_usd ?? 0;
            entry.input_tokens += group.input_tokens ?? 0;
            entry.output_tokens += group.output_tokens ?? 0;
            byModel.set(group.model, entry);
        }
    }
    return [...byModel.values()];
}

function summarize(groups) {
    const models = groups.map(group => ({
        name: group.model,
        requests: group.request_count,
        usd: group.usage_usd ?? 0,
        tokens: (group.input_tokens ?? 0) + (group.output_tokens ?? 0),
    }));
    const cost = models.reduce((sum, model) => sum + model.usd, 0);
    for (const model of models)
        model.widthPct = cost ? model.usd / cost * 100 : 0;
    return models;
}

// Maps GET /api/usage?group_by=model; widthPct is each model's cost share.
// Pass the balance period start to rebuild that period instead of the whole range.
export function parseUsage(json, since = null) {
    const totals = json?.totals;
    if (!totals)
        return null;
    // Buckets are daily, so a period starting mid-day also counts that whole day.
    const periodStart = Number.isFinite(since) && since >= seconds(json.from) ? since : null;
    const rebuild = periodStart !== null && (json.buckets?.length ?? 0) > 0;
    const groups = rebuild ? periodGroups(json.buckets, periodStart) : totals.groups ?? [];
    return {models: summarize(groups), totals, buckets: json.buckets ?? [], since: rebuild ? periodStart : null};
}
