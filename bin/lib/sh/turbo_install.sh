#!/usr/bin/env bash
# Shared Antigravity Turbo (Go GUI/CLI) installer, updater, and legacy migrator

turbo_repo_slug() {
    echo "${ANTIGRAVITY_REPO_SLUG:-RezaRashidi/antigravity-suite-manager}"
}

turbo_release_base_url() {
    if [ -n "${ANTIGRAVITY_TURBO_RELEASE_BASE:-}" ]; then
        echo "${ANTIGRAVITY_TURBO_RELEASE_BASE%/}"
        return 0
    fi
    echo "https://github.com/$(turbo_repo_slug)/releases"
}

turbo_repo_version() {
    local repo_dir="$1"
    if [ -n "$repo_dir" ] && [ -f "${repo_dir}/VERSION" ]; then
        tr -d '[:space:]' < "${repo_dir}/VERSION" | sed 's/^v//'
        return 0
    fi
    echo "0.0.0"
}

turbo_release_arch() {
    local m
    m="$(uname -m 2>/dev/null || echo x86_64)"
    case "$m" in
        x86_64|amd64) echo "linux-amd64" ;;
        aarch64|arm64) echo "linux-arm64" ;;
        *) echo "linux-amd64" ;;
    esac
}

turbo_installed_version() {
    local bin_path="$1"
    [ -z "$bin_path" ] || [ ! -x "$bin_path" ] && return 1
    local out
    out=$("$bin_path" version --json 2>/dev/null || true)
    [ -z "$out" ] && return 1
    if command -v python3 >/dev/null 2>&1; then
        python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(str(d.get("version","")).lstrip("v"))' <<<"$out" 2>/dev/null || true
        return 0
    fi
    sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"v\{0,1\}\([^"]*\)".*/\1/p' <<<"$out" | head -n 1
}

turbo_find_binary() {
    local rhome="${REAL_HOME:-$HOME}"
    local cand
    for cand in \
        "${ANTIGRAVITY_TURBO_BIN:-}" \
        "${rhome}/.local/bin/antigravity-turbo" \
        "${rhome}/.config/antigravity/bin/antigravity-turbo" \
        "/usr/local/bin/antigravity-turbo"; do
        if [ -n "$cand" ] && [ -x "$cand" ]; then
            echo "$cand"
            return 0
        fi
    done
    if command -v antigravity-turbo >/dev/null 2>&1; then
        command -v antigravity-turbo
        return 0
    fi
    return 1
}

turbo_stage_binary() {
    local src_bin="$1"
    local target_bin="${2:-${REAL_HOME:-$HOME}/.local/bin}"
    local conf_dir="${3:-${REAL_HOME:-$HOME}/.config/antigravity}"
    local conf_bin="${conf_dir}/bin"

    mkdir -p "$target_bin" "$conf_bin" 2>/dev/null || true

    local dest_main="${target_bin}/antigravity-turbo"
    local tmp_main="${dest_main}.tmp.$$"
    cp -f "$src_bin" "$tmp_main"
    chmod 0755 "$tmp_main"
    mv -f "$tmp_main" "$dest_main"

    if [ "$conf_bin" != "$target_bin" ]; then
        rm -f "${conf_bin}/antigravity-turbo" 2>/dev/null || true
        ln -sfn "$dest_main" "${conf_bin}/antigravity-turbo" 2>/dev/null || cp -f "$dest_main" "${conf_bin}/antigravity-turbo" 2>/dev/null || true
        chmod 0755 "${conf_bin}/antigravity-turbo" 2>/dev/null || true
    fi

    if [ "${ANTIGRAVITY_TEST:-0}" != "1" ]; then
        if [ -w "/usr/local/bin" ]; then
            ln -sfn "$dest_main" "/usr/local/bin/antigravity-turbo" 2>/dev/null || true
        elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
            sudo -n ln -sfn "$dest_main" "/usr/local/bin/antigravity-turbo" 2>/dev/null || true
        fi
    fi

    echo "$dest_main"
}

turbo_verify_sha256() {
    local file_path="$1"
    local asset_name="$2"
    local sums_file="$3"
    if [ ! -f "$sums_file" ]; then
        echo "[WARN] Missing SHA256SUMS.txt manifest for ${asset_name}" >&2
        return 1
    fi
    local expected actual
    expected=$(awk -v a="$asset_name" '$2==a || $2==("./" a) {print tolower($1); exit}' "$sums_file" 2>/dev/null || true)
    if [ -z "$expected" ]; then
        echo "[WARN] No SHA256 entry for ${asset_name} in ${sums_file}" >&2
        return 1
    fi
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum "$file_path" | awk '{print tolower($1)}')
    elif command -v shasum >/dev/null 2>&1; then
        actual=$(shasum -a 256 "$file_path" | awk '{print tolower($1)}')
    else
        echo "[WARN] Neither sha256sum nor shasum found to verify ${asset_name}" >&2
        return 1
    fi
    if [ "$expected" != "$actual" ]; then
        echo "[WARN] SHA256 mismatch for ${asset_name} (expected ${expected}, got ${actual})" >&2
        return 1
    fi
    return 0
}

ensure_antigravity_turbo_installed() {
    local repo_dir="$1"
    local target_bin="${2:-${REAL_HOME:-$HOME}/.local/bin}"
    local conf_dir="${3:-${REAL_HOME:-$HOME}/.config/antigravity}"
    local force="${4:-0}"

    local desired_ver asset rel_base tmp_dir tmp_bin
    desired_ver="$(turbo_repo_version "$repo_dir")"
    asset="antigravity-turbo-$(turbo_release_arch)"
    rel_base="$(turbo_release_base_url)"

    local existing="${target_bin}/antigravity-turbo"
    local repo_commit="" recorded_commit=""
    if [ -n "$repo_dir" ] && [ -d "${repo_dir}/.git" ] && command -v git >/dev/null 2>&1; then
        repo_commit="$(git -C "$repo_dir" rev-parse HEAD 2>/dev/null || true)"
        recorded_commit="$(cat "${conf_dir}/.turbo_installed_commit" 2>/dev/null || true)"
    fi
    if [ "$force" != "1" ] && [ -x "$existing" ]; then
        local cur_ver
        cur_ver="$(turbo_installed_version "$existing" || true)"
        if [ -n "$cur_ver" ] && [ "$cur_ver" = "$desired_ver" ] && { [ -z "$repo_commit" ] || [ "$repo_commit" = "$recorded_commit" ]; }; then
            turbo_stage_binary "$existing" "$target_bin" "$conf_dir" >/dev/null
            echo "$existing"
            return 0
        fi
    fi

    tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/agy-turbo-inst.XXXXXX")
    _AGY_TMP_CLEANUP="$tmp_dir"
    trap 'rm -rf "${_AGY_TMP_CLEANUP:-}"' EXIT INT TERM
    tmp_bin="${tmp_dir}/${asset}"
    local acquired=false

    # 1. Local prebuilt dist artifact (only when same commit or no git repo)
    if [ -x "${repo_dir}/dist/${asset}" ] && { [ -z "$repo_commit" ] || [ "$repo_commit" = "$recorded_commit" ] || [ "$force" != "1" ]; }; then
        local dist_ver
        dist_ver="$(turbo_installed_version "${repo_dir}/dist/${asset}" || true)"
        if [ "$dist_ver" = "$desired_ver" ] || [ "$desired_ver" = "0.0.0" ]; then
            cp -f "${repo_dir}/dist/${asset}" "$tmp_bin" && chmod 0755 "$tmp_bin"
            acquired=true
        fi
    fi

    # 2. Download pinned vVERSION release from GitHub Releases
    if [ "$acquired" != true ] && [ "$desired_ver" != "0.0.0" ] && command -v curl >/dev/null 2>&1; then
        local url sums_url sums_file url_cand
        sums_file="${tmp_dir}/SHA256SUMS.txt"
        url_cand="${rel_base}/download/v${desired_ver}"
        url="${url_cand}/${asset}"
        sums_url="${url_cand}/SHA256SUMS.txt"
        if curl -fsSL --connect-timeout 8 --max-time 90 "$url" -o "$tmp_bin" 2>/dev/null; then
            chmod 0755 "$tmp_bin"
            curl -fsSL --connect-timeout 6 --max-time 20 "$sums_url" -o "$sums_file" 2>/dev/null || rm -f "$sums_file"
            if turbo_verify_sha256 "$tmp_bin" "$asset" "$sums_file" && "$tmp_bin" version >/dev/null 2>&1; then
                acquired=true
            else
                rm -f "$tmp_bin" "$sums_file"
            fi
        fi
    fi

    # 3. Build locally from updated Go source if Go toolchain is present
    if [ "$acquired" != true ] && [ -n "$repo_dir" ] && [ -d "${repo_dir}/cmd/antigravity-turbo" ] && command -v go >/dev/null 2>&1; then
        echo "[INFO] Building antigravity-turbo from local Go source..." >&2
        if (cd "$repo_dir" && CGO_ENABLED=1 go build -mod=mod -ldflags="-s -w -X 'gioui.org/app.ID=antigravity-turbo'" -o "$tmp_bin" ./cmd/antigravity-turbo 2>/dev/null); then
            chmod 0755 "$tmp_bin"
            if "$tmp_bin" version >/dev/null 2>&1; then
                acquired=true
            fi
        fi
    fi

    # 4. Fallback: GitHub latest/download release
    if [ "$acquired" != true ] && command -v curl >/dev/null 2>&1; then
        local url sums_url sums_file url_cand
        sums_file="${tmp_dir}/SHA256SUMS.txt"
        url_cand="${rel_base}/latest/download"
        url="${url_cand}/${asset}"
        sums_url="${url_cand}/SHA256SUMS.txt"
        if curl -fsSL --connect-timeout 8 --max-time 90 "$url" -o "$tmp_bin" 2>/dev/null; then
            chmod 0755 "$tmp_bin"
            curl -fsSL --connect-timeout 6 --max-time 20 "$sums_url" -o "$sums_file" 2>/dev/null || rm -f "$sums_file"
            if turbo_verify_sha256 "$tmp_bin" "$asset" "$sums_file" && "$tmp_bin" version >/dev/null 2>&1; then
                acquired=true
            else
                rm -f "$tmp_bin" "$sums_file"
            fi
        fi
    fi

    if [ "$acquired" = true ] && [ -x "$tmp_bin" ]; then
        local installed_path
        installed_path="$(turbo_stage_binary "$tmp_bin" "$target_bin" "$conf_dir")"
        [ -n "$repo_commit" ] && printf '%s\n' "$repo_commit" > "${conf_dir}/.turbo_installed_commit" 2>/dev/null || true
        rm -rf "$tmp_dir"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
        echo "$installed_path"
        return 0
    fi

    rm -rf "$tmp_dir"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
    if [ -x "$existing" ]; then
        echo "$existing"
        return 0
    fi
    return 1
}

migrate_legacy_suite_to_turbo() {
    local repo_dir="$1"
    local target_bin="${2:-${REAL_HOME:-$HOME}/.local/bin}"
    local conf_dir="${3:-${REAL_HOME:-$HOME}/.config/antigravity}"
    local force="${4:-0}"

    local turbo_bin
    turbo_bin="$(ensure_antigravity_turbo_installed "$repo_dir" "$target_bin" "$conf_dir" "$force" 2>/dev/null || turbo_find_binary || true)"
    [ -z "$turbo_bin" ] || [ ! -x "$turbo_bin" ] && return 1

    local app_dir="" ide_dir=""
    local paths_conf="${conf_dir}/paths.conf"
    if [ -f "$paths_conf" ]; then
        app_dir=$(grep -E '^APP_INSTALL_DIR=' "$paths_conf" 2>/dev/null | head -n 1 | cut -d'=' -f2- | tr -d '"' | tr -d "'" || true)
        ide_dir=$(grep -E '^IDE_INSTALL_DIR=' "$paths_conf" 2>/dev/null | head -n 1 | cut -d'=' -f2- | tr -d '"' | tr -d "'" || true)
    fi

    local sc_args=("shortcut" "--desktop" "--menu")
    [ -n "$app_dir" ] && sc_args+=("--app-dir" "$app_dir")
    [ -n "$ide_dir" ] && sc_args+=("--ide-dir" "$ide_dir")
    "$turbo_bin" "${sc_args[@]}" >/dev/null 2>&1 || true

    mkdir -p "$conf_dir" 2>/dev/null || true
    turbo_repo_version "$repo_dir" > "${conf_dir}/.turbo_migrated_version" 2>/dev/null || true
    echo "$turbo_bin"
    return 0
}

turbo_has_display() {
    [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]
}

launch_turbo_gui() {
    local turbo_bin="$1"
    local detached="${2:-1}"
    [ -z "$turbo_bin" ] || [ ! -x "$turbo_bin" ] && return 1
    [ "${ANTIGRAVITY_TEST:-0}" = "1" ] && return 0
    turbo_has_display || return 1

    if [ "$detached" = "1" ]; then
        if command -v setsid >/dev/null 2>&1; then
            setsid -f "$turbo_bin" gui >/dev/null 2>&1 </dev/null || nohup "$turbo_bin" gui >/dev/null 2>&1 </dev/null &
        else
            nohup "$turbo_bin" gui >/dev/null 2>&1 </dev/null &
        fi
        return 0
    fi
    exec "$turbo_bin" gui
}
