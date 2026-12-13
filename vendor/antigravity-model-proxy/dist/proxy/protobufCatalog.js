"use strict";
/**
 * gRPC-web protobuf encoder/decoder and GetAvailableModels custom model injector.
 */
const http = require("http");
const https = require("https");
const { log } = require("./proxyLog");
const { generateModelPlaceholderId, loadCustomModels } = require("./catalog");

function readVarint(buf, offset) {
    let result = 0n;
    let shift = 0n;
    let bytes = 0;
    while (offset + bytes < buf.length && bytes < 10) {
        const byte = buf[offset + bytes];
        result |= BigInt(byte & 0x7f) << shift;
        bytes++;
        if (!(byte & 0x80)) {
            const val = Number(result & 0xffffffffn) >>> 0;
            return { value: val, bytes, truncated: false };
        }
        shift += 7n;
    }
    return { value: 0, bytes: 0, truncated: true };
}

function encodeVarint(value) {
    const parts = [];
    let v = value >>> 0;
    do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v !== 0) b |= 0x80;
        parts.push(b);
    } while (v !== 0);
    return Buffer.from(parts);
}

function parseProtoInternal(buf, offset, end, depth = 0) {
    const fields = [];
    const limit = Math.min(Math.max(0, end), buf.length);
    let pos = Math.max(0, offset);
    if (depth > 32) return { fields, endPos: pos, exact: false };
    while (pos < limit) {
        const start = pos;
        const tagVarint = readVarint(buf, pos);
        if (tagVarint.truncated || tagVarint.bytes <= 0) return { fields, endPos: pos, exact: false };
        const tag = tagVarint.value;
        const wireType = tag & 0x07;
        const fieldNum = tag >>> 3;
        if (fieldNum === 0) return { fields, endPos: pos, exact: false };
        pos += tagVarint.bytes;
        if (wireType === 0) {
            const v = readVarint(buf, pos);
            if (v.truncated || v.bytes <= 0 || pos + v.bytes > limit) return { fields, endPos: start, exact: false };
            fields.push({ tag, wireType, fieldNum, value: v.value, start, end: pos + v.bytes });
            pos += v.bytes;
        } else if (wireType === 2) {
            const lenVarint = readVarint(buf, pos);
            if (lenVarint.truncated || lenVarint.bytes <= 0) return { fields, endPos: start, exact: false };
            pos += lenVarint.bytes;
            const len = lenVarint.value;
            if (len < 0 || pos + len > limit) return { fields, endPos: start, exact: false };
            const sub = len > 0 ? parseProtoInternal(buf, pos, pos + len, depth + 1) : { fields: [], exact: false };
            const hasChildren = len > 0 && sub.exact && sub.fields.length > 0;
            fields.push({ tag, wireType, fieldNum, value: hasChildren ? sub.fields : buf.subarray(pos, pos + len), start, end: pos + len });
            pos += len;
        } else if (wireType === 1) {
            if (pos + 8 > limit) return { fields, endPos: start, exact: false };
            fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 8), start, end: pos + 8 });
            pos += 8;
        } else if (wireType === 5) {
            if (pos + 4 > limit) return { fields, endPos: start, exact: false };
            fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 4), start, end: pos + 4 });
            pos += 4;
        } else {
            return { fields, endPos: start, exact: false };
        }
    }
    return { fields, endPos: pos, exact: pos === limit };
}

function parseProto(buf, offset, end) {
    return parseProtoInternal(buf, offset, end, 0).fields;
}

function encodeProtoBuf(fields) {
    const parts = [];
    for (const field of fields) {
        const tagBuf = encodeVarint(field.tag);
        const data = field.value;
        const lenBuf = encodeVarint(data.length);
        parts.push(tagBuf, lenBuf, data);
    }
    return Buffer.concat(parts);
}

function findModelEntryFieldTag(fields) {
    const tagCounts = new Map();
    for (const f of fields) {
        if (f.wireType === 2) tagCounts.set(f.tag, (tagCounts.get(f.tag) || 0) + 1);
    }
    let bestTag = null;
    let bestCount = 0;
    for (const [tag, count] of tagCounts) {
        if (count > bestCount) {
            bestCount = count;
            bestTag = tag;
        }
    }
    if (bestTag !== null && bestCount >= 2) {
        const sample = fields.find((f) => f.tag === bestTag && Array.isArray(f.value));
        if (sample) return bestTag;
    }
    return bestTag;
}

function extractFieldMapping(entry) {
    const mapping = new Map();
    for (const f of entry) {
        if (f.wireType === 2 && Buffer.isBuffer(f.value)) mapping.set(f.fieldNum, "string");
        else if (f.wireType === 0) mapping.set(f.fieldNum, "varint");
        else if (f.wireType === 2 && Array.isArray(f.value)) mapping.set(f.fieldNum, "bytes");
    }
    return mapping;
}

function encodeModelEntryForGetModels(name, displayName, mapping) {
    const fields = [];
    for (const [fieldNum, protoType] of mapping) {
        if (protoType === "string") {
            const tag = (fieldNum << 3) | 2;
            if (fieldNum === 1) fields.push({ tag, value: Buffer.from(name, "utf-8") });
            else if (fieldNum === 2) fields.push({ tag, value: Buffer.from(displayName, "utf-8") });
            else fields.push({ tag, value: Buffer.alloc(0) });
        } else if (protoType === "varint") {
            fields.push({ tag: (fieldNum << 3) | 0, value: encodeVarint(0) });
        } else {
            fields.push({ tag: (fieldNum << 3) | 2, value: Buffer.alloc(0) });
        }
    }
    return encodeProtoBuf(fields);
}

function handleGetAvailableModelsProxy(res, reqBody, lsUrl) {
    let lsParsed;
    try {
        lsParsed = new URL(lsUrl);
        if (!["http:", "https:"].includes(lsParsed.protocol)) throw new Error("Invalid protocol");
        const lsHost = lsParsed.hostname.toLowerCase();
        if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(lsHost)) throw new Error("Non-loopback language server host rejected");
    } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid language server URL" } }));
        return;
    }
    const client = lsParsed.protocol === "https:" ? https : http;
    const options = {
        method: "POST",
        hostname: lsParsed.hostname,
        port: lsParsed.port || (lsParsed.protocol === "https:" ? "443" : "80"),
        path: lsParsed.pathname + lsParsed.search,
        headers: {
            "Content-Type": "application/grpc-web+proto",
            Accept: "application/grpc-web+proto",
            "Content-Length": String(reqBody.length),
        },
        rejectUnauthorized: false,
    };
    const lsReq = client.request(options, (lsRes) => {
        const chunks = [];
        lsRes.on("data", (chunk) => chunks.push(chunk));
        lsRes.on("error", (err) => {
            log.error("[Proxy] GetAvailableModels upstream read error:", err.message);
            if (!res.headersSent) { res.writeHead(502); res.end(); }
        });
        lsRes.on("end", () => {
            const responseBuf = Buffer.concat(chunks);
            const customModels = loadCustomModels();
            let modifiedBuf = responseBuf;
            if (customModels.length > 0 && responseBuf.length > 6) {
                try {
                    const flags = responseBuf[0];
                    const msgLen = responseBuf.readUInt32BE(1);
                    // Only mutate uncompressed gRPC-web data frames (flags === 0) and preserve trailing frames/trailers.
                    if (flags === 0 && msgLen > 0 && 5 + msgLen <= responseBuf.length) {
                        const msgBody = responseBuf.subarray(5, 5 + msgLen);
                        const trailing = responseBuf.subarray(5 + msgLen);
                        const parsed = parseProto(msgBody, 0, msgBody.length);
                        const modelTag = findModelEntryFieldTag(parsed);
                        if (modelTag !== null) {
                            const sampleEntry = parsed.find((f) => f.tag === modelTag && Array.isArray(f.value));
                            if (sampleEntry && Array.isArray(sampleEntry.value)) {
                                const fieldMapping = extractFieldMapping(sampleEntry.value);
                                const newParts = [msgBody];
                                for (const m of customModels) {
                                    const placeholderId = generateModelPlaceholderId(m);
                                    const entry = encodeModelEntryForGetModels("models/" + placeholderId, m.displayName, fieldMapping);
                                    newParts.push(encodeVarint(modelTag), encodeVarint(entry.length), entry);
                                    log.info(`[Proxy] Injected into GetAvailableModels: ${m.displayName} => ${placeholderId}`);
                                }
                                const newMsgBody = Buffer.concat(newParts);
                                const newHeader = Buffer.alloc(5);
                                newHeader[0] = flags;
                                newHeader.writeUInt32BE(newMsgBody.length, 1);
                                modifiedBuf = Buffer.concat([newHeader, newMsgBody, trailing]);
                            }
                        }
                    }
                } catch (err) {
                    log.error("[Proxy] Failed to inject models into GetAvailableModels:", err);
                }
            }
            res.writeHead(lsRes.statusCode || 200, {
                "Content-Type": "application/grpc-web+proto",
                "Content-Length": String(modifiedBuf.length),
            });
            res.end(modifiedBuf);
        });
    });
    lsReq.setTimeout(30000, () => {
        log.error("[Proxy] GetAvailableModels forward timed out");
        lsReq.destroy();
        if (!res.headersSent) { res.writeHead(504); res.end(); }
    });
    lsReq.on("error", (err) => {
        log.error("[Proxy] GetAvailableModels forward error:", err.message);
        if (!res.headersSent) { res.writeHead(502); res.end(); }
    });
    lsReq.write(reqBody);
    lsReq.end();
}

module.exports = {
    handleGetAvailableModelsProxy,
    readVarint,
    encodeVarint,
    parseProto,
    encodeProtoBuf,
};
