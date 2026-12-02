"""Account storage and vault repository for Antigravity multi-account."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Dict, List, Optional
from antigravity_suite.multi_account.models import AccountRecord, AccountToken
from antigravity_suite.multi_account.tokens import parse_jwt_claims


def get_accounts_dir() -> Path:
    env_dir = os.environ.get("ANTIGRAVITY_ACCOUNTS_DIR")
    if env_dir:
        p = Path(env_dir)
    else:
        real_h = Path(os.environ["REAL_HOME"]) if "REAL_HOME" in os.environ else Path.home()
        p = real_h / ".config" / "antigravity" / "accounts"
    p.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(p, 0o700)
    except OSError:
        pass
    return p


def _safe_account_path(email: str) -> Path:
    cleaned = (email or "").strip()
    if not cleaned or len(cleaned) > 254 or "/" in cleaned or "\\" in cleaned or ".." in cleaned or "\x00" in cleaned or "@" not in cleaned:
        raise ValueError(f"Invalid account email identifier: {email!r}")
    base = get_accounts_dir().resolve()
    target = (base / f"{cleaned}.json").resolve()
    if target.parent != base:
        raise ValueError(f"Unsafe account path for email: {email!r}")
    return target


def _write_json_0600(target: Path, payload: dict) -> None:
    tmp = target.with_suffix(".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    tmp.replace(target)


def load_account_from_file(path: Path) -> Optional[AccountRecord]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            d = json.load(f)
        tok_d = d.get("token", {})
        acc_tok = AccountToken(
            access_token=tok_d.get("access_token", ""),
            refresh_token=tok_d.get("refresh_token", ""),
            expiry=tok_d.get("expiry", ""),
            token_type=tok_d.get("token_type", "Bearer"),
        )
        claims = parse_jwt_claims(d.get("id_token", ""))
        email = d.get("email") or d.get("id_token_email") or claims.get("email", "")
        if not email:
            return None
        return AccountRecord(
            email=email,
            name=d.get("name") or claims.get("name", email.split("@")[0]),
            sub=d.get("sub") or claims.get("sub", ""),
            token=acc_tok,
            id_token=d.get("id_token", ""),
            auth_method=d.get("auth_method", "consumer"),
            plan=d.get("plan", "Unknown"),
            tier=d.get("tier", "UNKNOWN_TIER"),
            is_bypassed=bool(d.get("is_bypassed", False)),
        )
    except Exception:
        return None


def save_account_to_vault(rec: AccountRecord) -> Path:
    target = _safe_account_path(rec.email)
    data = {
        "email": rec.email,
        "name": rec.name,
        "sub": rec.sub,
        "token": rec.token.to_dict() if rec.token else {},
        "id_token": rec.id_token,
        "auth_method": rec.auth_method,
        "plan": rec.plan,
        "tier": rec.tier,
        "tier_type": getattr(rec, "tier_type", ""),
        "is_primary": rec.is_primary,
        "is_bypassed": getattr(rec, "is_bypassed", False),
    }
    _write_json_0600(target, data)
    return target


def list_vault_accounts() -> List[AccountRecord]:
    accounts: Dict[str, AccountRecord] = {}
    for p in get_accounts_dir().glob("*.json"):
        if p.name not in ("bindings.json", "oauth_credentials.json", "subagent_policy.json", "account_order.json"):
            acc = load_account_from_file(p)
            if acc:
                accounts[acc.email] = acc
    homes = [Path.home()]
    if "REAL_HOME" in os.environ and Path(os.environ["REAL_HOME"]).is_dir():
        homes.append(Path(os.environ["REAL_HOME"]))
    for h in homes:
        for prim_p in h.glob(".*/jetski-standalone-oauth-token"):
            prim_acc = load_account_from_file(prim_p)
            if prim_acc:
                prim_acc.is_primary = True
                accounts.setdefault(prim_acc.email, prim_acc)
                accounts[prim_acc.email].is_primary = True
    return list(accounts.values())


def remove_account_from_vault(email: str) -> bool:
    try:
        target = _safe_account_path(email)
    except ValueError:
        return False
    if target.is_file():
        target.unlink()
        return True
    return False


def set_primary_account(email: str) -> bool:
    accounts = list_vault_accounts()
    target = next((a for a in accounts if a.email.lower() == email.lower()), None)
    if not target:
        return False

    for a in accounts:
        a.is_primary = (a.email.lower() == email.lower())
        save_account_to_vault(a)

    token_data = {
        "token": target.token.to_dict() if target.token else {},
        "id_token": target.id_token,
        "email": target.email,
        "name": target.name,
        "auth_method": target.auth_method,
    }

    real_h = Path(os.environ["REAL_HOME"]) if "REAL_HOME" in os.environ and Path(os.environ["REAL_HOME"]).is_dir() else None
    if "ANTIGRAVITY_TEST" in os.environ:
        homes = [real_h] if real_h else []
    elif real_h and real_h != Path.home():
        homes = [real_h]
    else:
        homes = [Path.home()]
        if real_h and real_h not in homes:
            homes.append(real_h)
    for h in homes:
        for d_name in [".gemini", ".gemide"]:
            tok_dir = h / d_name
            if tok_dir.is_dir():
                tok_file = tok_dir / "jetski-standalone-oauth-token"
                try:
                    _write_json_0600(tok_file, token_data)
                except Exception:
                    pass

    # Update active binding in bindings.json
    bindings_file = get_accounts_dir() / "bindings.json"
    try:
        bindings = {}
        if bindings_file.is_file():
            with open(bindings_file, "r", encoding="utf-8") as f:
                bindings = json.load(f)
        bindings["__active_account"] = target.email
        _write_json_0600(bindings_file, bindings)
    except Exception:
        pass

    return True
