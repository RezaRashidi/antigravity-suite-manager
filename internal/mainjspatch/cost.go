package mainjspatch

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

const costSummaryMarker = ".costSummary!==void 0&&("

var (
	reCostFromBefore = regexp.MustCompile(`(` + ident + `)$`)
	reCostTailAfter  = regexp.MustCompile(`^(` + ident + `)\.costSummary=(` + ident + `)\.costSummary\)`)
)

// CostRepricerFamilyRule defines one configurable keyword-to-rate fallback rule ([input, output, cacheRead] USD per 1M tokens).
type CostRepricerFamilyRule struct {
	Match []string   `json:"match"`
	Rate  [3]float64 `json:"rate"`
}

// CostRepricerConfig supplies all model prices and optional fallback pricing rules dynamically (zero hardcoded JS prices).
type CostRepricerConfig struct {
	Models          map[string][3]float64    `json:"models"`
	FallbackEnabled bool                     `json:"fallbackEnabled"`
	DefaultRate     [3]float64               `json:"defaultRate"`
	FamilyRules     []CostRepricerFamilyRule `json:"familyRules,omitempty"`
}

// CostRepricerFactoryJS is the injected JS repricer factory wrapped around costSummary assignments.
const CostRepricerFactoryJS = `function costRepricerFactory(cfg) {
    const isCfgObj = Boolean(cfg && typeof cfg === 'object' && ('models' in cfg || 'fallbackEnabled' in cfg || 'defaultRate' in cfg));
    const rows = isCfgObj
        ? (cfg.models && typeof cfg.models === 'object' ? cfg.models : {})
        : (cfg && typeof cfg === 'object' ? cfg : {});
    const fallbackEnabled = isCfgObj ? Boolean(cfg.fallbackEnabled) : false;
    const validRate = (r) => Array.isArray(r) && r.length === 3 && r.every((v) => { const n = Number(v); return Number.isFinite(n) && n >= 0; });
    const normRate = (r) => [Number(r[0]), Number(r[1]), Number(r[2])];
    const defaultRate = isCfgObj && validRate(cfg.defaultRate) ? normRate(cfg.defaultRate) : null;
    const familyRules = isCfgObj && Array.isArray(cfg.familyRules)
        ? cfg.familyRules.filter((ru) => ru && Array.isArray(ru.match) && validRate(ru.rate)).map((ru) => ({
            match: ru.match.map((m) => String(m || '').trim().toLowerCase()).filter(Boolean),
            rate: normRate(ru.rate),
        }))
        : [];
    const done = new WeakSet();
    const PRICE_FIELDS = ['inputPricePerMillionTokens', 'outputPricePerMillionTokens', 'cacheReadPricePerMillionTokens'];
    const CATEGORIES = [['input', 0], ['cacheRead', 2], ['output', 1], ['thinking', 1], ['response', 1]];
    const count = (v) => { let n = 0; try { n = Number(v ?? 0); } catch { n = 0; } return Number.isFinite(n) && n > 0 ? n : 0; };
    const keyOf = (name) => {
        if (typeof name !== 'string' || name.length > 200) return '';
        let t = name.trim().toLowerCase().replace(/^.*\//, '').replace(/@.*$/, '');
        while (true) { const n = t.replace(/\s*\([^()]*\)\s*$/, ''); if (n === t) break; t = n; }
        t = t.replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').replace(/^model-(?:vertex-|google-|anthropic-|openai-)?/, '');
        while (true) { const n = t.replace(/-(?:minimal|low|medium|high|xhigh|thinking|preview|latest|tiered|maas)$/, ''); if (n === t) break; t = n; }
        return t;
    };
    const isBoundaryPrefix = (cand, pref) => {
        if (cand === pref) return true;
        if (!cand.startsWith(pref)) return false;
        const ch = cand.charAt(pref.length);
        return ch === '-' || ch === '_' || ch === '.' || ch === ':' || ch === '/';
    };
    const hasOwnPrices = (p) => PRICE_FIELDS.some((f) => count(p?.[f]) > 0);
    const isEmpty = (s) => Boolean(s) && typeof s === 'object' && count(s.estimatedCostUsd) === 0 && !hasOwnPrices(s.pricing);
    const resolveModelRate = (s) => {
        const p = s?.pricing;
        if (!p || typeof p !== 'object' || hasOwnPrices(p)) return null;
        const k = keyOf(p.modelName);
        if (!k) return null;
        if (validRate(rows[k])) return { rate: normRate(rows[k]), estimated: false };
        let bestKey = '';
        let bestRate = null;
        for (const rk of Object.keys(rows)) {
            if (!validRate(rows[rk])) continue;
            if ((isBoundaryPrefix(k, rk) || isBoundaryPrefix(rk, k)) && rk.length > bestKey.length) {
                bestKey = rk;
                bestRate = normRate(rows[rk]);
            }
        }
        if (bestRate) return { rate: bestRate, estimated: false };
        if (!fallbackEnabled) return null;
        for (const ru of familyRules) {
            for (const kw of ru.match) {
                if (k.includes(kw)) return { rate: ru.rate, estimated: true };
            }
        }
        if (defaultRate) return { rate: defaultRate, estimated: true };
        return null;
    };
    const rateOf = (s) => {
        const hit = resolveModelRate(s);
        return hit ? hit.rate : null;
    };
    const tokensOf = (s) => CATEGORIES.map(([n]) => count(s?.[n]?.tokens));
    const usd = (n) => (Number.isFinite(n) && n > 0 ? n : 0);
    const sameMain = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
    const costsAt = (t, r) => CATEGORIES.map(([, p], i) => (t[i] * r[p]) / 1e6);
    function writeCosts(s, c) {
        CATEGORIES.forEach(([n], i) => { if (s[n] && typeof s[n] === 'object') s[n].estimatedCostUsd = usd(c[i]); });
        s.estimatedCostUsd = usd(c[0] + c[1] + (s.output ? c[2] : c[3] + c[4]));
    }
    function writePrices(s, r, est) {
        const p = s.pricing;
        if (!r || !p || typeof p !== 'object') return;
        p.inputPricePerMillionTokens = r[0];
        p.outputPricePerMillionTokens = r[1];
        p.cacheReadPricePerMillionTokens = r[2];
        p.isEstimated = Boolean(est);
    }
    function fill(s) {
        if (!isEmpty(s)) return null;
        const hit = resolveModelRate(s);
        if (!hit || !hit.rate) return null;
        const c = costsAt(tokensOf(s), hit.rate);
        writeCosts(s, c);
        writePrices(s, hit.rate, hit.estimated);
        return c;
    }
    function reprice(summary) {
        if (!summary || typeof summary !== 'object' || done.has(summary)) return summary;
        done.add(summary);
        const steps = [];
        const turnCosts = summary.turnCosts && typeof summary.turnCosts === 'object' ? summary.turnCosts : {};
        for (const id of Object.keys(turnCosts)) {
            const e = turnCosts[id];
            if (!e || typeof e !== 'object') continue;
            const total = e.cumulativeTotal;
            const st = {
                total, open: isEmpty(total), ownRate: rateOf(total), totalTokens: tokensOf(total),
                rate: rateOf(e.turn), turnTokens: tokensOf(e.turn), subTokens: tokensOf(e.subagent),
            };
            st.turnCosts = fill(e.turn);
            st.subCosts = fill(e.subagent);
            steps.push(st);
        }
        const size = (t) => t[0] + t[1] + t[2];
        steps.sort((a, b) => size(a.totalTokens) - size(b.totalTokens));
        let before = [0, 0, 0, 0, 0];
        const sum = [0, 0, 0, 0, 0];
        let estimated = false;
        const add = (cs) => cs.forEach((v, i) => (sum[i] += v));
        for (const st of steps) {
            if (!st.total || typeof st.total !== 'object') continue;
            const grown = st.totalTokens.map((n, i) => Math.max(0, n - before[i]));
            const both = st.turnTokens.map((n, i) => n + st.subTokens[i]);
            if (st.turnCosts && sameMain(grown, st.turnTokens)) add(st.turnCosts);
            else if (st.turnCosts && sameMain(grown, both)) { add(st.turnCosts); if (st.subCosts) add(st.subCosts); }
            else if (st.rate) { add(costsAt(grown, st.rate)); estimated = true; }
            before = st.totalTokens;
            if (st.open) { writeCosts(st.total, sum); writePrices(st.total, st.ownRate, estimated); }
        }
        const subs = summary.subagentCosts && typeof summary.subagentCosts === 'object' ? summary.subagentCosts : {};
        const listedTok = [0, 0, 0, 0, 0], listedCost = [0, 0, 0, 0, 0];
        for (const id of Object.keys(subs)) {
            tokensOf(subs[id]).forEach((n, i) => (listedTok[i] += n));
            const cs = fill(subs[id]);
            if (cs) cs.forEach((v, i) => (listedCost[i] += v));
        }
        const total = summary.total;
        if (total && typeof total === 'object') {
            const all = total.subagent, allTok = tokensOf(all);
            let allCosts = null;
            if (isEmpty(all)) {
                if (rateOf(all)) allCosts = fill(all);
                else if (size(allTok) > 0 && sameMain(allTok, listedTok)) { writeCosts(all, listedCost); allCosts = listedCost; }
            }
            const main = total.turn;
            if (isEmpty(main)) {
                if (steps.length > 0 && sameMain(tokensOf(main), before)) { writeCosts(main, sum); writePrices(main, rateOf(main), estimated); }
                else fill(main);
            }
            const grand = total.cumulativeTotal;
            if (isEmpty(grand)) {
                const r = rateOf(grand), tok = tokensOf(grand);
                if (steps.length === 0 && size(allTok) === 0) fill(grand);
                else {
                    const withSub = before.map((n, i) => n + allTok[i]);
                    if (!sameMain(tok, before)) {
                        if (sameMain(tok, withSub)) { if (allCosts) add(allCosts); }
                        else if (r) { add(costsAt(tok.map((n, i) => Math.max(0, n - before[i])), r)); estimated = true; }
                    }
                    writeCosts(grand, sum);
                    writePrices(grand, r, estimated);
                }
            }
        }
        return summary;
    }
    return function safeReprice(summary) {
        try { return reprice(summary); } catch (_) { return summary; }
    };
}`

type costPlace struct {
	start int
	end   int
	from  string
	to    string
}

// PatchCostRepricer wraps costSummary assignments using an exact-match priceTable ([input, output, cacheRead] per 1M tokens).
func PatchCostRepricer(source string, priceTable map[string][3]float64) (string, int) {
	return PatchCostRepricerWithConfig(source, CostRepricerConfig{
		Models:          priceTable,
		FallbackEnabled: false,
	})
}

// PatchCostRepricerWithConfig wraps costSummary assignments in jetskiAgent/main.js with a data-driven,
// crash-proof repricer configured dynamically from settings (zero hardcoded JS fallback rates).
func PatchCostRepricerWithConfig(source string, cfg CostRepricerConfig) (string, int) {
	if !strings.Contains(source, costSummaryMarker) {
		return source, 0
	}
	var places []costPlace
	for cursor := 0; ; {
		rel := strings.Index(source[cursor:], costSummaryMarker)
		if rel < 0 {
			break
		}
		at := cursor + rel
		cursor = at + 1
		beforeStart := at - 60
		if beforeStart < 0 {
			beforeStart = 0
		}
		from := reCostFromBefore.FindStringSubmatch(source[beforeStart:at])
		afterStart := at + len(costSummaryMarker)
		afterEnd := afterStart + 200
		if afterEnd > len(source) {
			afterEnd = len(source)
		}
		rest := reCostTailAfter.FindStringSubmatch(source[afterStart:afterEnd])
		if len(from) < 2 || len(rest) < 3 || rest[2] != from[1] {
			continue
		}
		places = append(places, costPlace{
			start: at - len(from[1]),
			end:   afterStart + len(rest[0]),
			from:  from[1],
			to:    rest[1],
		})
	}
	if len(places) == 0 {
		return source, 0
	}
	if cfg.Models == nil {
		cfg.Models = map[string][3]float64{}
	}
	cfgJSON, err := json.Marshal(cfg)
	if err != nil {
		return source, 0
	}
	fnExpr := fmt.Sprintf("(%s)(%s)", CostRepricerFactoryJS, string(cfgJSON))
	var b strings.Builder
	b.Grow(len(source) + len(fnExpr)*len(places))
	last := 0
	for _, p := range places {
		b.WriteString(source[last:p.start])
		b.WriteString(fmt.Sprintf("%s.costSummary!==void 0&&(%s.costSummary=(%s)(%s.costSummary))", p.from, p.to, fnExpr, p.from))
		last = p.end
	}
	b.WriteString(source[last:])
	return b.String(), len(places)
}
