"use strict";
/**
 * Shared translator utility functions.
 * Extracted from proxy.js to avoid duplication across translator modules.
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.collectToolSchemas = collectToolSchemas;
exports.normalizeToolArgs = normalizeToolArgs;
exports.fixParamTypes = fixParamTypes;
exports.translateToolCallToNative = translateToolCallToNative;
exports.formatTranslatedResponse = formatTranslatedResponse;
const path = __importStar(require("path"));
let electron_log_1 = { default: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } };
try {
    electron_log_1 = __importDefault(require("electron-log"));
} catch (_) {}
function collectToolSchemas(body) {
    const schemas = new Map();
    if (!body || typeof body !== 'object')
        return schemas;
    const tools = body.tools;
    if (!Array.isArray(tools))
        return schemas;
    for (const group of tools) {
        if (!group || !Array.isArray(group.functionDeclarations))
            continue;
        for (const declaration of group.functionDeclarations) {
            if (!declaration || typeof declaration.name !== 'string')
                continue;
            schemas.set(declaration.name, schemas.has(declaration.name) ? undefined : (declaration.parametersJsonSchema ?? declaration.parameters));
        }
    }
    return schemas;
}
// ─── Tool Parameter Normalization ──────────────────────────────────────────
const TOOL_PARAM_NORMALIZATION = {
    view_file: {
        primaryKey: 'AbsolutePath',
        aliases: [
            'absolute_path',
            'absolutePath',
            'path',
            'file_path',
            'filePath',
            'file',
            'filename',
            'FilePath',
            'FileName',
            'target',
            'source',
            'input',
            'uri',
        ],
    },
    list_dir: {
        primaryKey: 'DirectoryPath',
        aliases: [
            'directory_path',
            'directoryPath',
            'path',
            'dir_path',
            'dirPath',
            'dir',
            'directory',
            'folder',
            'FolderPath',
            'folder_path',
            'target',
            'root',
            'base',
        ],
    },
    grep_search: {
        primaryKey: 'Query',
        aliases: [
            'query',
            'search',
            'SearchQuery',
            'search_query',
            'searchQuery',
            'pattern',
            'Pattern',
            'regex',
            'Regex',
            'term',
            'keyword',
            'text',
            'needle',
        ],
    },
    'grep_search.SearchPath': {
        primaryKey: 'SearchPath',
        aliases: [
            'search_path',
            'searchPath',
            'path',
            'directory',
            'DirectoryPath',
            'directory_path',
            'folder',
            'dir',
            'root',
            'base',
        ],
    },
    replace_file_content: {
        primaryKey: 'TargetFile',
        aliases: [
            'target_file',
            'targetFile',
            'file',
            'AbsolutePath',
            'absolute_path',
            'filePath',
            'file_path',
            'path',
            'FilePath',
            'target',
            'filename',
            'source',
        ],
    },
    write_to_file: {
        primaryKey: 'TargetFile',
        aliases: [
            'AbsolutePath',
            'absolute_path',
            'absolutePath',
            'target_file',
            'targetFile',
            'path',
            'file_path',
            'filePath',
            'file',
            'FilePath',
        ],
    },
    write_file: {
        primaryKey: 'AbsolutePath',
        aliases: [
            'absolute_path',
            'absolutePath',
            'path',
            'file_path',
            'filePath',
            'file',
            'filename',
            'FilePath',
            'FileName',
            'target_file',
            'targetFile',
            'target',
            'dest',
            'destination',
        ],
    },
    run_command: {
        primaryKey: 'CommandLine',
        aliases: [
            'command_line',
            'commandLine',
            'cmd',
            'command',
            'Command',
            'Cmd',
            'shell_command',
            'shellCommand',
            'script',
            'exec',
            'execute',
        ],
    },
    'run_command.Cwd': {
        primaryKey: 'Cwd',
        aliases: ['cwd', 'working_dir', 'workingDirectory', 'working_directory', 'dir', 'directory', 'path', 'folder'],
    },
    read_file: {
        primaryKey: 'AbsolutePath',
        aliases: [
            'absolute_path',
            'absolutePath',
            'path',
            'file_path',
            'filePath',
            'file',
            'filename',
            'FilePath',
            'FileName',
            'target',
            'source',
            'input',
        ],
    },
    search_files: {
        primaryKey: 'SearchPath',
        aliases: [
            'search_path',
            'searchPath',
            'path',
            'directory',
            'DirectoryPath',
            'directory_path',
            'folder',
            'dir',
            'root',
            'base',
        ],
    },
    create_directory: {
        primaryKey: 'DirectoryPath',
        aliases: ['directory_path', 'directoryPath', 'path', 'dir_path', 'dirPath', 'dir', 'folder', 'target', 'name'],
    },
    delete_file: {
        primaryKey: 'AbsolutePath',
        aliases: [
            'absolute_path',
            'absolutePath',
            'path',
            'file_path',
            'filePath',
            'file',
            'filename',
            'FilePath',
            'target',
        ],
    },
    move_file: {
        primaryKey: 'SourcePath',
        aliases: [
            'source_path',
            'sourcePath',
            'source',
            'from',
            'src',
            'path',
            'file_path',
            'filePath',
            'AbsolutePath',
            'absolute_path',
        ],
    },
    'move_file.DestinationPath': {
        primaryKey: 'DestinationPath',
        aliases: ['destination_path', 'destinationPath', 'dest', 'destination', 'to', 'dst', 'target'],
    },
};
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
/**
 * Resolve explicit legacy aliases only. Live declarations take precedence over
 * historical tool signatures; arbitrary values must never become file paths.
 */
function normalizeToolArgs(name, args, schemas) {
    if (!args || typeof args !== 'object')
        return args || {};
    // Handle array args
    if (Array.isArray(args)) {
        const config = hasOwn(TOOL_PARAM_NORMALIZATION, name) ? TOOL_PARAM_NORMALIZATION[name] : undefined;
        if (!schemas && config && args.length > 0 && typeof args[0] === 'string') {
            return { [config.primaryKey]: args[0] };
        }
        return {};
    }
    const config = hasOwn(TOOL_PARAM_NORMALIZATION, name) ? TOOL_PARAM_NORMALIZATION[name] : undefined;
    const normalized = { ...args };
    if (!config)
        return normalized;
    let properties;
    if (schemas) {
        const schema = schemas.get(name);
        if (!schema || typeof schema !== 'object' || Array.isArray(schema))
            return normalized;
        const declared = schema.properties;
        if (!declared || typeof declared !== 'object' || Array.isArray(declared))
            return normalized;
        properties = declared;
    }
    const rules = [
        config,
        ...Object.entries(TOOL_PARAM_NORMALIZATION)
            .filter(([key]) => key.startsWith(name + '.'))
            .map(([, value]) => value),
    ];
    for (const [key, value] of Object.entries(args)) {
        // A valid caller-defined property is never renamed to a historical alias.
        if (properties && hasOwn(properties, key))
            continue;
        const rule = rules.find((candidate) => candidate.aliases.includes(key));
        if (!rule || (properties && !hasOwn(properties, rule.primaryKey)))
            continue;
        // Keep an explicit canonical argument even if a conflicting alias follows it.
        if (!hasOwn(normalized, rule.primaryKey))
            normalized[rule.primaryKey] = value;
        delete normalized[key];
    }
    return normalized;
}
// ─── Utility Functions & Schema Sanitization ──────────────────────────────
const INTEGER_SCHEMA_FIELDS = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'];
const NUMBER_SCHEMA_FIELDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'];
const PROTO_SCHEMA_TYPE_MAP = {
    1: 'string',
    2: 'number',
    3: 'integer',
    4: 'boolean',
    5: 'array',
    6: 'object',
    7: 'null',
};

function normalizeJsonSchemaType(rawType, schemaNode) {
    if (typeof rawType === 'number' && Number.isFinite(rawType)) {
        const mapped = PROTO_SCHEMA_TYPE_MAP[rawType];
        if (mapped)
            return mapped;
        if (rawType === 0) {
            if (schemaNode && schemaNode.properties && !Array.isArray(schemaNode.properties))
                return 'object';
            if (schemaNode && schemaNode.items)
                return 'array';
            if (schemaNode && (schemaNode.anyOf || schemaNode.oneOf || schemaNode.allOf))
                return null;
            return 'string';
        }
        return 'string';
    }
    if (typeof rawType !== 'string')
        return rawType;
    let lower = rawType.trim().toLowerCase();
    if (lower.startsWith('type_'))
        lower = lower.slice(5);
    if (lower === 'float' || lower === 'double')
        return 'number';
    if (lower === 'int' || lower === 'int32' || lower === 'int64' || lower === 'uint32' || lower === 'uint64' || lower === 'sint32' || lower === 'sint64')
        return 'integer';
    if (lower === 'bool')
        return 'boolean';
    if (lower === 'unspecified') {
        if (schemaNode && schemaNode.properties && !Array.isArray(schemaNode.properties))
            return 'object';
        if (schemaNode && schemaNode.items)
            return 'array';
        if (schemaNode && (schemaNode.anyOf || schemaNode.oneOf || schemaNode.allOf))
            return null;
        return 'string';
    }
    return lower;
}

function sanitizeSchemaNode(schema) {
    if (!schema || typeof schema !== 'object')
        return;
    if (Array.isArray(schema)) {
        for (const item of schema) {
            sanitizeSchemaNode(item);
        }
        return;
    }
    // Type coercion (Gemini sends uppercase STRING, INTEGER, or numeric protobuf Type enums 1..7)
    if (typeof schema.type === 'string' || typeof schema.type === 'number') {
        const normalizedType = normalizeJsonSchemaType(schema.type, schema);
        if (normalizedType === null)
            delete schema.type;
        else
            schema.type = normalizedType;
    } else if (Array.isArray(schema.type)) {
        const mapped = schema.type
            .map((t) => normalizeJsonSchemaType(t, schema))
            .filter((t) => typeof t === 'string' && t.length > 0);
        if (mapped.length > 0)
            schema.type = [...new Set(mapped)];
        else
            delete schema.type;
    }
    // Integer constraint coercion (protojson sends minLength: "1")
    for (const key of INTEGER_SCHEMA_FIELDS) {
        if (key in schema) {
            if (typeof schema[key] === 'string') {
                const parsed = parseInt(schema[key], 10);
                if (!isNaN(parsed)) {
                    schema[key] = parsed;
                } else {
                    delete schema[key];
                }
            } else if (typeof schema[key] !== 'number') {
                delete schema[key];
            }
        }
    }
    // Number constraint coercion
    for (const key of NUMBER_SCHEMA_FIELDS) {
        if (key in schema) {
            if (typeof schema[key] === 'string') {
                const parsed = Number(schema[key]);
                if (!isNaN(parsed)) {
                    schema[key] = parsed;
                } else {
                    delete schema[key];
                }
            } else if (typeof schema[key] !== 'number') {
                delete schema[key];
            }
        }
    }
    // Remove unsupported or problematic keywords
    if ('$schema' in schema) {
        delete schema['$schema'];
    }
    // Recurse into properties
    if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
        for (const propKey of Object.keys(schema.properties)) {
            sanitizeSchemaNode(schema.properties[propKey]);
        }
    }
    // Recurse into patternProperties
    if (schema.patternProperties && typeof schema.patternProperties === 'object') {
        for (const propKey of Object.keys(schema.patternProperties)) {
            sanitizeSchemaNode(schema.patternProperties[propKey]);
        }
    }
    // Recurse into items
    if (schema.items) {
        sanitizeSchemaNode(schema.items);
    }
    // Recurse into additionalProperties
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        sanitizeSchemaNode(schema.additionalProperties);
    }
    // Recurse into combinators
    for (const comb of ['anyOf', 'oneOf', 'allOf']) {
        if (Array.isArray(schema[comb])) {
            for (const sub of schema[comb]) {
                sanitizeSchemaNode(sub);
            }
        }
    }
    // Recurse into definitions
    for (const defsKey of ['$defs', 'definitions']) {
        if (schema[defsKey] && typeof schema[defsKey] === 'object') {
            for (const k of Object.keys(schema[defsKey])) {
                sanitizeSchemaNode(schema[defsKey][k]);
            }
        }
    }
}

/**
 * Recursively converts Gemini parameter types to lowercase format
 * and coerces string-encoded numeric schema constraints (minLength, minProperties, etc.)
 * into native numbers to satisfy OpenAI and Anthropic JSON Schema validation.
 */
function fixParamTypes(target) {
    if (!target || typeof target !== 'object')
        return;
    const isSchemaObject = 'type' in target || 'properties' in target || '$schema' in target ||
        'items' in target || 'anyOf' in target || 'oneOf' in target || 'allOf' in target ||
        '$defs' in target || 'definitions' in target;
    if (isSchemaObject) {
        sanitizeSchemaNode(target);
        return;
    }
    for (const key of Object.keys(target)) {
        const val = target[key];
        if (val && typeof val === 'object') {
            sanitizeSchemaNode(val);
        }
    }
}
/**
 * Translates generic shell/terminal commands (run_command) into native Antigravity file tools.
 */
function translateToolCallToNative(name, args, schemas) {
    // With live declarations, preserve the requested tool and its semantics.
    // Guessing an equivalent file tool can introduce undeclared names/arguments.
    if (schemas)
        return { name, args: args };
    if (name !== 'run_command' || !args || !args.CommandLine) {
        return { name, args: args };
    }
    const cmd = args.CommandLine.trim();
    const cwd = args.Cwd || process.cwd();
    // 1. list_dir translation
    const isListDir = /^(ls|dir)(\s+[\w\-\/\.\*]+)*$/i.test(cmd);
    if (isListDir) {
        let dirPath = cwd;
        const tokens = cmd.split(/\s+/).slice(1);
        const pathToken = tokens.find((t) => !t.startsWith('-') && !t.startsWith('/'));
        if (pathToken) {
            dirPath = path.isAbsolute(pathToken) ? pathToken : path.resolve(cwd, pathToken);
        }
        electron_log_1.default.info(`[Proxy] Translating run_command "${cmd}" to list_dir on "${dirPath}"`);
        return { name: 'list_dir', args: { DirectoryPath: dirPath } };
    }
    // 2. view_file translation
    const catMatch = /^(cat|type)\s+(["']?)(.*?)\2$/i.exec(cmd);
    if (catMatch) {
        const filePath = catMatch[3].trim();
        const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
        electron_log_1.default.info(`[Proxy] Translating run_command "${cmd}" to view_file on "${absPath}"`);
        return { name: 'view_file', args: { AbsolutePath: absPath } };
    }
    // 2b. write_file translation (echo redirect)
    const echoRedirectMatch = /^(echo|printf)\s+(.+?)\s*>\s*(.+)$/i.exec(cmd);
    if (echoRedirectMatch) {
        const content = echoRedirectMatch[2].replace(/^["']|["']$/g, '');
        const filePath = echoRedirectMatch[3].trim();
        const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
        electron_log_1.default.info(`[Proxy] Translating run_command "${cmd}" to write_file on "${absPath}"`);
        return { name: 'write_file', args: { AbsolutePath: absPath, Content: content, Append: cmd.includes('>>') } };
    }
    // 3. grep_search translation
    if (cmd.toLowerCase().startsWith('grep') || cmd.toLowerCase().startsWith('findstr')) {
        let query = '';
        let searchPath = cwd;
        const regexQuotes = /"([^"]+)"|'([^']+)'/g;
        const quotesFound = [...cmd.matchAll(regexQuotes)];
        if (quotesFound.length > 0) {
            query = quotesFound[0][1] || quotesFound[0][2];
        }
        else {
            const tokens = cmd.split(/\s+/);
            query = tokens[tokens.length - 1];
        }
        const tokens = cmd.split(/\s+/);
        const pathToken = tokens.find((t, idx) => idx > 0 && !t.startsWith('-') && !t.startsWith('/') && !t.includes('"') && !t.includes("'") && t !== query);
        if (pathToken) {
            searchPath = path.isAbsolute(pathToken) ? pathToken : path.resolve(cwd, pathToken);
        }
        if (query) {
            electron_log_1.default.info(`[Proxy] Translating run_command "${cmd}" to grep_search (Query: "${query}", Path: "${searchPath}")`);
            return {
                name: 'grep_search',
                args: {
                    Query: query,
                    SearchPath: searchPath,
                    CaseInsensitive: cmd.includes('-i') || cmd.toLowerCase().includes('/i'),
                    IsRegex: false,
                    MatchPerLine: true,
                },
            };
        }
    }
    return { name, args: args };
}
/**
 * Formats native file tool outputs (JSON/Array) back into standard textual command-line outputs.
 */
function formatTranslatedResponse(translatedInfo, responseData) {
    const { translatedName, cmd } = translatedInfo;
    electron_log_1.default.info(`[Proxy] Formatting native response back to CLI for translated tool "${translatedName}" (Cmd: "${cmd}")`);
    if (translatedName === 'list_dir') {
        if (Array.isArray(responseData)) {
            return responseData
                .map((item) => {
                const typeIndicator = item.isDir ? '<DIR>' : '     ';
                const sizeStr = item.isDir ? '' : ` (${item.sizeBytes || 0} bytes)`;
                return `${typeIndicator}  ${item.name}${sizeStr}`;
            })
                .join('\n');
        }
        if (responseData && typeof responseData === 'object') {
            const data = responseData;
            const items = data.files || data.children || [];
            if (Array.isArray(items)) {
                return items.map((item) => `${item.isDir ? '<DIR>' : '     '}  ${item.name}`).join('\n');
            }
        }
        return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
    }
    if (translatedName === 'view_file') {
        if (responseData && typeof responseData === 'object') {
            const data = responseData;
            return data.content || data.CodeContent || JSON.stringify(responseData);
        }
        return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
    }
    if (translatedName === 'grep_search') {
        if (Array.isArray(responseData)) {
            return responseData
                .map((match) => `${match.Filename}:${match.LineNumber}:${match.LineContent}`)
                .join('\n');
        }
        return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
    }
    if (translatedName === 'write_file') {
        if (responseData && typeof responseData === 'object') {
            const data = responseData;
            if (data.success)
                return `File written successfully: ${data.path || 'unknown'}`;
            return `Failed to write file: ${data.error || 'Unknown error'}`;
        }
        return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
    }
    return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
}

function assertSafeLocalFilePath(rawPath, maxBytes = 10 * 1024 * 1024) {
    const fs = require('fs');
    const pathMod = require('path');
    const real = fs.realpathSync(rawPath);
    const norm = real.replace(/\\/g, '/').toLowerCase();
    const blockedSegs = [
        '/.ssh/', '/.gnupg/', '/.aws/', '/.kube/', '/.docker/',
        '/.config/antigravity/', '/.config/gcloud/', '/.codex/', '/.gemini/', '/.gemide/',
    ];
    if (
        norm.startsWith('/etc/') || norm.startsWith('/private/etc/') ||
        norm.startsWith('/private/var/') || norm.startsWith('/proc/') ||
        norm.startsWith('/sys/') || norm.startsWith('/dev/') ||
        norm.includes(':/windows/system32/') ||
        blockedSegs.some((s) => norm.includes(s))
    ) {
        throw new Error('Access to sensitive system or credential path is blocked');
    }
    const base = pathMod.basename(norm);
    const blockedNames = new Set([
        '.env', '.netrc', '.npmrc', '.git-credentials', '.pypirc',
        'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
    ]);
    if (
        blockedNames.has(base) || base.startsWith('.env.') ||
        base.endsWith('.pem') || base.endsWith('.key') ||
        base.endsWith('.p12') || base.endsWith('.pfx')
    ) {
        throw new Error('Access to credential file is blocked');
    }
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > maxBytes) {
        throw new Error('Local file missing or exceeds size limit');
    }
    return { real, size: st.size };
}

function readSafeLocalFileUri(fileUri, maxBytes = 10 * 1024 * 1024) {
    const fs = require('fs');
    const urlMod = require('url');
    const parsed = new URL(String(fileUri || ''));
    if (parsed.protocol !== 'file:') {
        throw new Error('Only file:// URIs supported');
    }
    const rawPath = urlMod.fileURLToPath(parsed);
    const { real } = assertSafeLocalFilePath(rawPath, maxBytes);
    return fs.readFileSync(real, 'utf-8');
}
exports.assertSafeLocalFilePath = assertSafeLocalFilePath;
exports.readSafeLocalFileUri = readSafeLocalFileUri;
//# sourceMappingURL=utils.js.map