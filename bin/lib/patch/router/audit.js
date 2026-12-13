'use strict';

const path = require('path');

function stripOuterQuotes(v) {
    if (typeof v !== 'string') return '';
    let s = v.trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
        try {
            const unq = JSON.parse(s);
            if (typeof unq === 'string') return unq.trim();
        } catch (_) {
            s = s.slice(1, -1).trim();
        }
    }
    return s;
}

function parseArgsObject(rawArgs) {
    if (!rawArgs) return {};
    if (typeof rawArgs === 'object') return rawArgs;
    if (typeof rawArgs === 'string') {
        try {
            const p = JSON.parse(rawArgs);
            return (p && typeof p === 'object') ? p : {};
        } catch (_) {}
    }
    return {};
}

function extractSkillFromPath(filePath) {
    const m = String(filePath || '').match(/\/skills\/([^/]+)\/SKILL\.md/i);
    return m ? m[1] : null;
}

function extractProjectFromPath(rawPath) {
    const p = stripOuterQuotes(String(rawPath || '')).replace(/^file:\/\//i, '');
    if (!p.startsWith('/')) return null;
    if (/^\/(?:tmp|proc|sys|dev|var|usr|etc|opt)\b/.test(p)) return null;
    const parts = p.split('/').filter(Boolean);
    if (!parts.length) return null;
    const hiddenDotIdx = parts.findIndex((x) => x.startsWith('.antigravity') || x === '.gemini');
    if (hiddenDotIdx >= 0) return parts[hiddenDotIdx];
    // Common developer roots: /home/<user>/<WorkspaceOrFolder>/<project>/...
    if (parts[0] === 'home' && parts.length >= 4) {
        const area = parts[2];
        if (/^(projects|phpstormprojects|src|repos|workspace|code|dev|work|git)$/i.test(area)) {
            return parts[3];
        }
        return parts[2];
    }
    return parts.length >= 2 ? parts[parts.length - 2] : parts[0];
}

function parseIsoMs(ts) {
    if (typeof ts === 'number') return Number.isFinite(ts) && ts > 0 ? ts : 0;
    if (typeof ts !== 'string') return 0;
    const trimmed = ts.trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : 0;
}

function extractContentTimestamps(content) {
    if (typeof content !== 'string' || !content) return { createdMs: 0, completedMs: 0, durationMs: 0 };
    const m1 = content.match(/Created At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.+-Z]+)/);
    const m2 = content.match(/Completed At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.+-Z]+)/);
    const createdMs = m1 ? parseIsoMs(m1[1]) : 0;
    const completedMs = m2 ? parseIsoMs(m2[1]) : 0;
    const durationMs = (createdMs > 0 && completedMs >= createdMs) ? (completedMs - createdMs) : 0;
    return { createdMs, completedMs, durationMs };
}

/**
 * Extract lightweight tool, skill, and project signals from a single parsed transcript row.
 * Shared between the dashboard indexer and deep Session Audit to prevent parser divergence.
 */
function extractRowArtifacts(row) {
    const tools = [];
    const skills = [];
    const projects = [];
    const fileReads = [];
    const fileEdits = [];
    const commands = [];
    const errors = [];
    if (!row || typeof row !== 'object') {
        return { tools, skills, projects, fileReads, fileEdits, commands, errors };
    }

    const rowType = String(row.type || '').toUpperCase();
    const content = typeof row.content === 'string' ? row.content : '';
    const stepIndex = row.step_index != null ? Number(row.step_index) : null;

    if (rowType === 'ERROR_MESSAGE' || row.error) {
        const msg = String(row.error || content || 'Unknown error').replace(/\s+/g, ' ').slice(0, 220);
        errors.push({ stepIndex, message: msg, timestamp: row.created_at || row.timestamp || null });
    }

    if (Array.isArray(row.tool_calls)) {
        for (const tc of row.tool_calls) {
            const tName = String(tc?.name || tc?.function?.name || '').trim();
            if (!tName) continue;
            tools.push(tName);
            const args = parseArgsObject(tc.args || tc.arguments || tc.function?.arguments);

            const fp = stripOuterQuotes(args.Path || args.AbsolutePath || args.TargetFile || args.File || args.path || '');
            if (fp) {
                const sk = extractSkillFromPath(fp);
                if (sk) skills.push(sk);
                const pr = extractProjectFromPath(fp);
                if (pr) projects.push(pr);
            }
            const cwd = stripOuterQuotes(args.Cwd || args.cwd || args.SearchDirectory || args.DirectoryPath || '');
            if (cwd) {
                const pr = extractProjectFromPath(cwd.endsWith('/') ? cwd + 'x' : cwd + '/x');
                if (pr) projects.push(pr);
            }

            if (/^(?:read_file|view_file|read_resource)$/i.test(tName) && fp) {
                const startLine = Number(args.StartLine || 0) || null;
                const endLine = Number(args.EndLine || 0) || null;
                fileReads.push({
                    filePath: fp,
                    range: (startLine && endLine) ? `L${startLine}-${endLine}` : '',
                    stepIndex,
                });
            } else if (/^(?:mcp_agy-fast_fast_read_slices|fast_read_slices)$/i.test(tName)) {
                if (Array.isArray(args.slices)) {
                    for (const sl of args.slices) {
                        const sp = stripOuterQuotes(sl?.path || '');
                        if (sp) {
                            const rTxt = Array.isArray(sl?.ranges) && sl.ranges[0] ? `L${sl.ranges[0][0]}-${sl.ranges[0][1]}` : '';
                            fileReads.push({ filePath: sp, range: rTxt, stepIndex });
                        }
                    }
                }
                if (Array.isArray(args.lineRanges)) {
                    for (const lr of args.lineRanges) {
                        const m = String(lr || '').match(/^([^:]+):(.*)$/);
                        if (m) fileReads.push({ filePath: stripOuterQuotes(m[1]), range: `L${m[2]}`, stepIndex });
                    }
                }
                if (Array.isArray(args.outlines)) {
                    for (const op of args.outlines) {
                        const sop = stripOuterQuotes(op || '');
                        if (sop) fileReads.push({ filePath: sop, range: 'outline', stepIndex });
                    }
                }
            } else if (/^(?:mcp_agy-fast_fast_quick_outline|fast_quick_outline)$/i.test(tName) && Array.isArray(args.paths)) {
                for (const op of args.paths) {
                    const sop = stripOuterQuotes(op || '');
                    if (sop) fileReads.push({ filePath: sop, range: 'outline', stepIndex });
                }
            } else if (/^(?:edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i.test(tName) && fp) {
                fileEdits.push({ filePath: fp, tool: tName, stepIndex });
            } else if (tName === 'mcp_agy-fast_fast_apply_edits' && Array.isArray(args.edits)) {
                for (const ed of args.edits) {
                    const ep = stripOuterQuotes(ed?.path || '');
                    if (ep) {
                        fileEdits.push({ filePath: ep, tool: tName, stepIndex });
                        const pr = extractProjectFromPath(ep);
                        if (pr) projects.push(pr);
                    }
                }
            } else if (/^(?:run_command|mcp_agy-fast_fast_run_checks)$/i.test(tName)) {
                if (Array.isArray(args.commands)) {
                    for (const cObj of args.commands) {
                        const subCmd = stripOuterQuotes(cObj?.command || cObj?.CommandLine || '');
                        if (subCmd) commands.push({ command: subCmd.slice(0, 220), cwd: stripOuterQuotes(cObj?.cwd || cwd || ''), exitCode: null, durationMs: 0, stepIndex });
                    }
                } else {
                    const cmd = stripOuterQuotes(args.CommandLine || args.command || '');
                    if (cmd) commands.push({ command: cmd.slice(0, 220), cwd, exitCode: null, durationMs: 0, stepIndex });
                }
            }
        }
    }

    // Parse standalone execution rows for outcomes (exit code, duration) or traces without PLANNER tool_calls
    if (rowType === 'VIEW_FILE' && content) {
        const mFile = content.match(/File Path:\s*`?(?:file:\/\/)?([^`\n]+)`?/);
        const mLines = content.match(/Showing lines (\d+) to (\d+)/);
        if (mFile) {
            const fp = stripOuterQuotes(mFile[1]);
            const sk = extractSkillFromPath(fp);
            if (sk) skills.push(sk);
            const pr = extractProjectFromPath(fp);
            if (pr) projects.push(pr);
            fileReads.push({
                filePath: fp,
                range: mLines ? `L${mLines[1]}-${mLines[2]}` : '',
                stepIndex,
                fromResultRow: true,
            });
        }
    } else if (rowType === 'CODE_ACTION' && content) {
        const mEdit = content.match(/made by the (\S+) tool to:\s*([^\s\n]+)/);
        if (mEdit) {
            const fp = stripOuterQuotes(mEdit[2]).replace(/\.$/, '');
            const pr = extractProjectFromPath(fp);
            if (pr) projects.push(pr);
            fileEdits.push({ filePath: fp, tool: mEdit[1], stepIndex, fromResultRow: true });
        }
    } else if (rowType === 'RUN_COMMAND') {
        const { durationMs } = extractContentTimestamps(content);
        let exitCode = row.exit_code != null ? Number(row.exit_code) : null;
        if (exitCode === null && content) {
            const mEx = content.match(/Command exited with code (-?\d+)/i);
            if (mEx) exitCode = Number(mEx[1]);
        }
        const mOut = content.match(/Command output:\s*\n?([\s\S]{0,180})/);
        commands.push({
            command: (mOut ? mOut[1] : content).replace(/\s+/g, ' ').trim().slice(0, 180),
            cwd: '',
            exitCode,
            durationMs,
            stepIndex,
            fromResultRow: true,
        });
    }

    return { tools, skills, projects, fileReads, fileEdits, commands, errors };
}

/**
 * Build full single-session forensics payload on demand for the Session Audit tab.
 */
function buildSessionAuditPayload({ cascadeId, rawText, summary, accountEmail, isSubagent, displayModelFn }) {
    const toolMap = new Map();
    const skillMap = new Map();
    const projectMap = new Map();
    const readMap = new Map();
    const editMap = new Map();
    const commands = [];
    const errors = [];
    const pendingCmds = [];
    const seenPlannerReads = new Set();
    const seenPlannerEdits = new Set();

    let createdAt = null;
    let updatedAt = null;
    let pos = 0;
    const len = rawText ? rawText.length : 0;

    while (pos < len) {
        let nl = rawText.indexOf('\n', pos);
        if (nl === -1) nl = len;
        const line = rawText.slice(pos, nl);
        pos = nl + 1;
        if (line.length < 4) continue;

        let row;
        try { row = JSON.parse(line); } catch (_) { continue; }
        const ts = row.created_at || row.timestamp || row.createdAt || null;
        if (ts && !createdAt) createdAt = ts;
        if (ts) updatedAt = ts;

        const art = extractRowArtifacts(row);
        for (const t of art.tools) toolMap.set(t, (toolMap.get(t) || 0) + 1);
        for (const sk of art.skills) skillMap.set(sk, (skillMap.get(sk) || 0) + 1);
        for (const pr of art.projects) projectMap.set(pr, (projectMap.get(pr) || 0) + 1);
        for (const er of art.errors) errors.push(er);

        for (const fr of art.fileReads) {
            const k = `${fr.filePath}|${fr.range}`;
            if (!fr.fromResultRow) {
                seenPlannerReads.add(fr.filePath);
            } else if (seenPlannerReads.has(fr.filePath)) {
                // Skip double-counting VIEW_FILE when PLANNER_RESPONSE already captured the read
                continue;
            }
            let cur = readMap.get(fr.filePath);
            if (!cur) {
                cur = { filePath: fr.filePath, count: 0, ranges: [] };
                readMap.set(fr.filePath, cur);
            }
            cur.count += 1;
            if (fr.range && cur.ranges.length < 8 && !cur.ranges.includes(fr.range)) {
                cur.ranges.push(fr.range);
            }
            void k;
        }

        for (const fe of art.fileEdits) {
            if (!fe.fromResultRow) {
                seenPlannerEdits.add(fe.filePath);
            } else if (seenPlannerEdits.has(fe.filePath)) {
                continue;
            }
            let cur = editMap.get(fe.filePath);
            if (!cur) {
                cur = { filePath: fe.filePath, count: 0, tools: [] };
                editMap.set(fe.filePath, cur);
            }
            cur.count += 1;
            if (fe.tool && !cur.tools.includes(fe.tool)) cur.tools.push(fe.tool);
        }

        for (const cmd of art.commands) {
            if (!cmd.fromResultRow) {
                const entry = {
                    stepIndex: cmd.stepIndex,
                    command: cmd.command,
                    cwd: cmd.cwd || '',
                    exitCode: null,
                    durationMs: 0,
                };
                commands.push(entry);
                pendingCmds.push(entry);
            } else if (pendingCmds.length > 0) {
                const target = pendingCmds.shift();
                if (cmd.exitCode !== null) target.exitCode = cmd.exitCode;
                if (cmd.durationMs > 0) target.durationMs = cmd.durationMs;
            } else {
                commands.push({
                    stepIndex: cmd.stepIndex,
                    command: cmd.command || '(command)',
                    cwd: cmd.cwd || '',
                    exitCode: cmd.exitCode,
                    durationMs: cmd.durationMs || 0,
                });
            }
        }
    }

    const fileReads = Array.from(readMap.values()).sort((a, b) => b.count - a.count || a.filePath.localeCompare(b.filePath));
    const repeatedFileReads = fileReads.filter((f) => f.count >= 2);
    const fileEdits = Array.from(editMap.values()).sort((a, b) => b.count - a.count || a.filePath.localeCompare(b.filePath));
    const tools = Array.from(toolMap.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
    const skills = Array.from(skillMap.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
    const projects = Array.from(projectMap.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

    const failedCommandsCount = commands.filter((c) => typeof c.exitCode === 'number' && c.exitCode !== 0).length;
    const rawTurns = summary ? (summary.visibleTurns?.length ? summary.visibleTurns : summary.turns) : [];
    const peakContextTokens = rawTurns.reduce((mx, t) => Math.max(mx, (t.inputTokens || 0) + (t.cacheReadTokens || 0)), summary?.lastTurnContext || 0);
    const contextLimit = summary?.contextLimit || 1048576;

    return {
        cascadeId,
        title: (summary && summary.title) || cascadeId.slice(0, 8),
        accountEmail: accountEmail || null,
        isSubagent: Boolean(isSubagent),
        model: summary?.lastModel || 'unknown',
        displayModel: displayModelFn ? displayModelFn(summary?.lastModel || 'unknown') : (summary?.lastModel || 'unknown'),
        createdAt,
        updatedAt,
        summary: {
            turns: rawTurns.length,
            steps: summary?.turns?.length || 0,
            inputTokens: summary?.totalInput || 0,
            cacheReadTokens: summary?.totalCache || 0,
            outputTokens: summary?.totalOutput || 0,
            thoughtsTokens: summary?.totalThoughts || 0,
            cacheHitPct: summary?.cacheHitPct || 0,
            sessionCostUsd: Math.round((summary?.sessionCost || 0) * 1e6) / 1e6,
            cacheSavingsUsd: Math.round((summary?.cacheSavings || 0) * 1e6) / 1e6,
            contextLimit,
            currentContextTokens: summary?.lastTurnContext || 0,
            peakContextTokens,
            peakContextPct: contextLimit > 0 ? Math.min(100, Math.round((peakContextTokens / contextLimit) * 1000) / 10) : 0,
            decodeTokPerSec: summary?.decodeTokPerSec || 0,
            e2eTokPerSec: summary?.e2eTokPerSec || 0,
            ttftMedianMs: summary?.ttftMedianMs || 0,
            quarantinedCount: summary?.quarantinedCount || 0,
            toolCallsCount: tools.reduce((acc, x) => acc + x.count, 0),
            uniqueFilesRead: fileReads.length,
            repeatedReadsCount: repeatedFileReads.reduce((acc, x) => acc + (x.count - 1), 0),
            filesEditedCount: fileEdits.length,
            commandsCount: commands.length,
            failedCommandsCount,
            errorsCount: errors.length,
            anomaliesCount: summary?.cacheAnomalies?.length || 0,
        },
        tools,
        skills,
        projects,
        fileReads: fileReads.slice(0, 50),
        repeatedFileReads: repeatedFileReads.slice(0, 30),
        fileEdits: fileEdits.slice(0, 50),
        commands: commands.slice(-50).reverse(),
        errors: errors.slice(-20).reverse(),
        cacheAnomalies: (summary?.cacheAnomalies || []).slice(-20).reverse(),
        turns: rawTurns.slice(-80),
    };
}

module.exports = {
    parseIsoMs,
    extractRowArtifacts,
    buildSessionAuditPayload,
};
