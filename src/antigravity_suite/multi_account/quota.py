"""Quota telemetry fetching and parsing for multi-account accounts."""

from __future__ import annotations

import json
import urllib.request
from typing import List, Optional
from antigravity_suite.multi_account.models import AccountRecord, QuotaBucket
from antigravity_suite.multi_account.tokens import is_token_expired, refresh_access_token
from antigravity_suite.multi_account.ua import get_authentic_user_agent


def parse_quota_buckets(groups: list) -> List[QuotaBucket]:
    buckets: List[QuotaBucket] = []
    for g in groups:
        gname = g.get("displayName", "")
        family = "gemini" if "Gemini" in gname else ("claude" if ("Claude" in gname or "GPT" in gname) else "other")
        for b in g.get("buckets", []):
            win = b.get("window", "").lower()
            tag_win = "5h" if ("5h" in win or "5 hour" in win or "five" in win) else "weekly"
            buckets.append(
                QuotaBucket(
                    family=family,
                    window=tag_win,
                    fraction=float(b.get("remainingFraction", 1.0)),
                    reset_time=b.get("resetTime", ""),
                )
            )
    return buckets


def fetch_account_quotas(account: AccountRecord) -> List[QuotaBucket]:
    if not account.token or not account.token.access_token:
        return []
    if is_token_expired(account.token.expiry) and account.token.refresh_token:
        res = refresh_access_token(account.token.refresh_token)
        if res:
            account.token.access_token, account.token.expiry = res[0], res[1]

    url = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"
    req = urllib.request.Request(
        url,
        data=b"{}",
        headers={
            "Authorization": f"Bearer {account.token.access_token}",
            "Content-Type": "application/json",
            "User-Agent": get_authentic_user_agent(),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            data = json.loads(resp.read().decode("utf-8", "ignore"))
            groups = data.get("groups", [])
            buckets = parse_quota_buckets(groups)
            account.quotas = buckets
            return buckets
    except Exception:
        pass

    # Fallback for Free / Starter Quota accounts where retrieveUserQuotaSummary returns 403 (#3501)
    try:
        m_req = urllib.request.Request(
            "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
            data=b'{"project": "aicode-consumers"}',
            headers={
                "Authorization": f"Bearer {account.token.access_token}",
                "Content-Type": "application/json",
                "User-Agent": get_authentic_user_agent(),
            },
        )
        with urllib.request.urlopen(m_req, timeout=5.0) as resp:
            m_data = json.loads(resp.read().decode("utf-8", "ignore"))
            models = m_data.get("models", {})
            fam_entries = {}
            for k, m in models.items():
                if not isinstance(m, dict) or k.endswith("-disabled") or m.get("disabled"):
                    continue
                qi = m.get("quotaInfo") or {}
                if "remainingFraction" not in qi:
                    continue
                low = k.lower()
                fam = "argon" if "argon" in low else ("claude" if ("claude" in low or "gpt" in low or "oss" in low) else "gemini")
                slot = fam_entries.setdefault(fam, {"primary": [], "fallback": []})
                slot["fallback" if (low.startswith("tab_") or low.startswith("chat_")) else "primary"].append(
                    (float(qi.get("remainingFraction", 1.0)), str(qi.get("resetTime", "")))
                )
            out = []
            for fam in ("gemini", "argon", "claude"):
                g = fam_entries.get(fam)
                if not g:
                    continue
                items = g["primary"] or g["fallback"]
                if not items:
                    continue
                min_frac = min(x[0] for x in items)
                rst = next((x[1] for x in items if x[1]), "")
                out.append(QuotaBucket(family=fam, window="weekly", fraction=min_frac, reset_time=rst))
            account.quotas = out
            return out
    except Exception:
        return []


def fetch_account_tier(account: AccountRecord) -> str:
    if not account.token or not account.token.access_token:
        return account.tier
    if is_token_expired(account.token.expiry) and account.token.refresh_token:
        res = refresh_access_token(account.token.refresh_token)
        if res:
            account.token.access_token, account.token.expiry = res[0], res[1]

    # 1. Fetch available models dynamically via Google API
    try:
        url = "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels"
        req = urllib.request.Request(
            url,
            data=b'{"project": "aicode-consumers"}',
            headers={
                "Authorization": f"Bearer {account.token.access_token}",
                "Content-Type": "application/json",
                "User-Agent": get_authentic_user_agent(),
            },
        )
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            data = json.loads(resp.read().decode("utf-8", "ignore"))
            models = data.get("models", {})
            enabled_ids = [
                k for k, m in models.items()
                if isinstance(m, dict) and not k.endswith("-disabled") and not m.get("disabled")
            ]
            model_names = [
                models[k].get("displayName") or k for k in enabled_ids if (models[k].get("displayName") or k)
            ]
            account.available_models = model_names

            has_free_notice = any(
                k.endswith("-disabled")
                or str(m.get("tagTitle", "")).lower() == "paid pro"
                or "not included with your current plan" in str(m.get("tagDescription", "")).lower()
                or "available on paid" in str(m.get("tagDescription", "")).lower()
                for k, m in models.items()
                if isinstance(m, dict)
            )
            has_paid_exclusive = (not has_free_notice) and any(
                ("5-5" in k or "gemini-4-neon" in k or "gemini-4-carbon" in k)
                for k in enabled_ids
            )

            if has_paid_exclusive:
                account.tier_type = "Paid Pro"
                account.tier = "Paid Pro"
                account.plan = "Google AI Pro (Paid)"
                return account.tier
            account.tier_type = "Free"
            account.tier = "FREE"
            account.plan = "Free"
            return account.tier
    except Exception:
        pass

    # 2. Fallback to loadCodeAssist
    try:
        url = "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"
        req = urllib.request.Request(
            url,
            data=b"{}",
            headers={
                "Authorization": f"Bearer {account.token.access_token}",
                "Content-Type": "application/json",
                "User-Agent": get_authentic_user_agent(),
            },
        )
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            data = json.loads(resp.read().decode("utf-8", "ignore"))
            sub_type = data.get("currentTier", {}).get("upgradeSubscriptionType", "")
            if sub_type == "GDP_HELIUM":
                account.tier_type = "Paid Pro"
                account.tier = "Paid Pro"
                account.plan = "Google AI Pro (Paid)"
                return account.tier
            elif sub_type == "GOOGLE_ONE_HELIUM":
                account.tier_type = "Free Pro"
                account.tier = "Free Pro"
                account.plan = "Google AI Pro (Free)"
                return account.tier
            paid = data.get("paidTier") or data.get("g1Tier") or data.get("userTier")
            if paid and (paid.get("name") or paid.get("id")):
                account.plan = paid.get("name", "Google AI Pro")
                account.tier = "PRO"
                account.tier_type = "Free Pro"
                return account.tier
    except Exception:
        pass

    if any(q.family == "claude" for q in account.quotas) or len(account.quotas) >= 4:
        account.tier_type = "Free Pro"
        account.plan = "Google AI Pro"
        account.tier = "PRO"
        return "PRO"
    account.tier_type = "Free"
    return account.tier
