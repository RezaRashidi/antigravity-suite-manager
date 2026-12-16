// Self-contained ISO/IEC 18004 Byte-Mode QR Code (EC Level M, Versions 1..12) + Pure-DOM SVG renderer.
// Zero external dependencies, zero CDN requests, zero innerHTML (Trusted Types / strict CSP compatible).
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
        QR_GF_EXP[i] = x;
        QR_GF_EXP[i + 255] = x;
        QR_GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
})();

function qrGfMul(a, b) {
    return (a === 0 || b === 0) ? 0 : QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRsGenPoly(ecCount) {
    let poly = new Uint8Array([1]);
    for (let i = 0; i < ecCount; i++) {
        const next = new Uint8Array(poly.length + 1);
        const factor = QR_GF_EXP[i];
        for (let j = 0; j < poly.length; j++) {
            next[j] ^= poly[j];
            next[j + 1] ^= qrGfMul(poly[j], factor);
        }
        poly = next;
    }
    return poly;
}

function qrRsCompute(data, ecCount) {
    const gen = qrRsGenPoly(ecCount);
    const out = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i++) {
        const factor = data[i] ^ out[0];
        for (let j = 0; j < ecCount - 1; j++) out[j] = out[j + 1];
        out[ecCount - 1] = 0;
        if (factor !== 0) {
            for (let j = 0; j < ecCount; j++) {
                out[j] ^= qrGfMul(gen[j + 1], factor);
            }
        }
    }
    return out;
}

// [ecPerBlock, blocksG1, dataG1, blocksG2, dataG2, alignmentCenters]
const QR_SPECS_M = [
    null,
    [10, 1, 16, 0, 0, []],
    [16, 1, 28, 0, 0, [6, 18]],
    [26, 1, 44, 0, 0, [6, 22]],
    [18, 2, 32, 0, 0, [6, 26]],
    [24, 2, 43, 0, 0, [6, 30]],
    [16, 4, 27, 0, 0, [6, 34]],
    [18, 4, 31, 0, 0, [6, 22, 38]],
    [22, 2, 38, 2, 39, [6, 24, 42]],
    [22, 3, 36, 2, 37, [6, 26, 46]],
    [26, 4, 43, 1, 44, [6, 28, 50]],
    [30, 1, 50, 4, 51, [6, 30, 54]],
    [22, 6, 36, 2, 37, [6, 32, 58]],
];

function qrEncodeBytesUTF8(text) {
    const s = String(text || '');
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
    const enc = unescape(encodeURIComponent(s));
    const arr = new Uint8Array(enc.length);
    for (let i = 0; i < enc.length; i++) arr[i] = enc.charCodeAt(i);
    return arr;
}

function qrBchBits(val, poly, deg) {
    let d = val << deg;
    for (let i = 31; i >= deg; i--) {
        if (d & (1 << i)) d ^= (poly << (i - deg));
    }
    return (val << deg) | d;
}

function qrMaskBit(mask, r, c) {
    switch (mask) {
    case 0: return ((r + c) % 2) === 0;
    case 1: return (r % 2) === 0;
    case 2: return (c % 3) === 0;
    case 3: return ((r + c) % 3) === 0;
    case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) % 2) === 0;
    case 5: return (((r * c) % 2) + ((r * c) % 3)) === 0;
    case 6: return ((((r * c) % 2) + ((r * c) % 3)) % 2) === 0;
    default: return ((((r + c) % 2) + ((r * c) % 3)) % 2) === 0;
    }
}

function qrPenalty(grid, size) {
    let score = 0;
    for (let r = 0; r < size; r++) {
        let run = 1;
        for (let c = 1; c < size; c++) {
            if (grid[r * size + c] === grid[r * size + c - 1]) run++;
            else { if (run >= 5) score += run - 2; run = 1; }
        }
        if (run >= 5) score += run - 2;
    }
    for (let c = 0; c < size; c++) {
        let run = 1;
        for (let r = 1; r < size; r++) {
            if (grid[r * size + c] === grid[(r - 1) * size + c]) run++;
            else { if (run >= 5) score += run - 2; run = 1; }
        }
        if (run >= 5) score += run - 2;
    }
    for (let r = 0; r < size - 1; r++) {
        for (let c = 0; c < size - 1; c++) {
            const v = grid[r * size + c];
            if (v === grid[r * size + c + 1] && v === grid[(r + 1) * size + c] && v === grid[(r + 1) * size + c + 1]) {
                score += 3;
            }
        }
    }
    let dark = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i]) dark++;
    const pct = (dark * 100) / grid.length;
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
}

function encodeQrMatrix(text) {
    const raw = qrEncodeBytesUTF8(text);
    let ver = 0;
    for (let v = 1; v < QR_SPECS_M.length; v++) {
        const sp = QR_SPECS_M[v];
        const totalDataBytes = sp[1] * sp[2] + sp[3] * sp[4];
        const lenBits = v >= 10 ? 16 : 8;
        if (4 + lenBits + raw.length * 8 <= totalDataBytes * 8) {
            ver = v;
            break;
        }
    }
    if (!ver) return null;
    const sp = QR_SPECS_M[ver];
    const [ecPerBlock, g1Count, g1Data, g2Count, g2Data, align] = sp;
    const totalDataBytes = g1Count * g1Data + g2Count * g2Data;
    const lenBits = ver >= 10 ? 16 : 8;

    const bits = [];
    const pushBits = (val, n) => {
        for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4);
    pushBits(raw.length, lenBits);
    for (let i = 0; i < raw.length; i++) pushBits(raw[i], 8);
    const maxDataBits = totalDataBytes * 8;
    for (let i = 0; i < 4 && bits.length < maxDataBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const dataBytes = new Uint8Array(totalDataBytes);
    for (let i = 0; i < bits.length / 8; i++) {
        let b = 0;
        for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
        dataBytes[i] = b;
    }
    for (let i = bits.length / 8, p = 0; i < totalDataBytes; i++, p++) {
        dataBytes[i] = (p & 1) ? 0x11 : 0xec;
    }

    const blocks = [];
    const eccs = [];
    let off = 0;
    const totalBlocks = g1Count + g2Count;
    for (let i = 0; i < totalBlocks; i++) {
        const sz = i < g1Count ? g1Data : g2Data;
        const blk = dataBytes.subarray(off, off + sz);
        blocks.push(blk);
        eccs.push(qrRsCompute(blk, ecPerBlock));
        off += sz;
    }
    const maxBlkLen = Math.max(g1Data, g2Data || 0);
    const interleaved = [];
    for (let c = 0; c < maxBlkLen; c++) {
        for (let b = 0; b < blocks.length; b++) {
            if (c < blocks[b].length) interleaved.push(blocks[b][c]);
        }
    }
    for (let c = 0; c < ecPerBlock; c++) {
        for (let b = 0; b < eccs.length; b++) interleaved.push(eccs[b][c]);
    }

    const size = 17 + ver * 4;
    const base = new Int8Array(size * size).fill(-1);
    const isFunc = new Uint8Array(size * size);
    const setFn = (r, c, v) => {
        if (r < 0 || c < 0 || r >= size || c >= size) return;
        base[r * size + c] = v ? 1 : 0;
        isFunc[r * size + c] = 1;
    };
    const drawFinder = (r0, c0) => {
        for (let dr = -1; dr <= 7; dr++) {
            for (let dc = -1; dc <= 7; dc++) {
                const rr = r0 + dr, cc = c0 + dc;
                if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
                const on = (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) &&
                    (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
                setFn(rr, cc, on ? 1 : 0);
            }
        }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);
    for (let i = 8; i < size - 8; i++) {
        setFn(6, i, (i & 1) === 0 ? 1 : 0);
        setFn(i, 6, (i & 1) === 0 ? 1 : 0);
    }
    for (let i = 0; i < align.length; i++) {
        for (let j = 0; j < align.length; j++) {
            if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
            const r0 = align[i], c0 = align[j];
            for (let dr = -2; dr <= 2; dr++) {
                for (let dc = -2; dc <= 2; dc++) {
                    const on = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
                    setFn(r0 + dr, c0 + dc, on ? 1 : 0);
                }
            }
        }
    }
    setFn(size - 8, 8, 1);
    for (let i = 0; i < 9; i++) {
        if (!isFunc[8 * size + i]) isFunc[8 * size + i] = 1;
        if (!isFunc[i * size + 8]) isFunc[i * size + 8] = 1;
    }
    for (let i = 0; i < 8; i++) isFunc[8 * size + (size - 1 - i)] = 1;
    for (let i = 0; i < 7; i++) isFunc[(size - 1 - i) * size + 8] = 1;
    if (ver >= 7) {
        const vBits = qrBchBits(ver, 0x1f25, 12);
        for (let i = 0; i < 18; i++) {
            const bit = (vBits >> i) & 1;
            const a = Math.floor(i / 3), b = size - 11 + (i % 3);
            setFn(a, b, bit);
            setFn(b, a, bit);
        }
    }

    let bitIdx = 0;
    const totalCodeBits = interleaved.length * 8;
    let dir = -1;
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let step = 0; step < size; step++) {
            const r = dir === -1 ? (size - 1 - step) : step;
            for (let lr = 0; lr < 2; lr++) {
                const c = right - lr;
                if (isFunc[r * size + c]) continue;
                let bit = 0;
                if (bitIdx < totalCodeBits) {
                    bit = (interleaved[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
                    bitIdx++;
                }
                base[r * size + c] = bit;
            }
        }
        dir = -dir;
    }

    let bestMask = 0, bestScore = Infinity, bestGrid = null;
    for (let m = 0; m < 8; m++) {
        const grid = new Uint8Array(size * size);
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                const idx = r * size + c;
                const val = base[idx] === 1 ? 1 : 0;
                grid[idx] = isFunc[idx] ? val : (qrMaskBit(m, r, c) ? (val ^ 1) : val);
            }
        }
        // ECC Level M format indicator is 00
        const fmt = qrBchBits((0b00 << 3) | m, 0x537, 10) ^ 0x5412;
        for (let i = 0; i < 6; i++) {
            const b = (fmt >> (14 - i)) & 1;
            grid[8 * size + i] = b;
            grid[(size - 1 - i) * size + 8] = b;
        }
        grid[8 * size + 7] = (fmt >> 8) & 1;
        grid[(size - 7) * size + 8] = (fmt >> 8) & 1;
        grid[8 * size + 8] = (fmt >> 7) & 1;
        grid[7 * size + 8] = (fmt >> 6) & 1;
        for (let i = 0; i < 6; i++) grid[(5 - i) * size + 8] = (fmt >> (5 - i)) & 1;
        for (let i = 0; i < 8; i++) grid[8 * size + (size - 8 + i)] = (fmt >> (7 - i)) & 1;

        const sc = qrPenalty(grid, size);
        if (sc < bestScore) {
            bestScore = sc;
            bestMask = m;
            bestGrid = grid;
        }
    }
    return { size, grid: bestGrid, version: ver, mask: bestMask };
}

function buildQrSvgElement(urlText, pxSize = 160, quietModules = 3) {
    const q = encodeQrMatrix(urlText);
    if (!q || typeof document === 'undefined' || typeof document.createElementNS !== 'function') return null;
    const total = q.size + quietModules * 2;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
    svg.setAttribute('width', String(pxSize));
    svg.setAttribute('height', String(pxSize));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `QR code for ${String(urlText || '')}`);
    svg.style.cssText = 'display:block;max-width:100%;height:auto;border-radius:8px;background:#ffffff;shape-rendering:crispEdges;';

    const bg = document.createElementNS(ns, 'rect');
    bg.setAttribute('x', '0');
    bg.setAttribute('y', '0');
    bg.setAttribute('width', String(total));
    bg.setAttribute('height', String(total));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    const segs = [];
    for (let r = 0; r < q.size; r++) {
        let c = 0;
        while (c < q.size) {
            if (q.grid[r * q.size + c]) {
                const start = c;
                while (c < q.size && q.grid[r * q.size + c]) c++;
                segs.push(`M${start + quietModules} ${r + quietModules}h${c - start}v1h-${c - start}z`);
            } else {
                c++;
            }
        }
    }
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', segs.join(''));
    path.setAttribute('fill', '#000000');
    svg.appendChild(path);
    return svg;
}

root.__AntigravityQrSvg = { encodeQrMatrix, buildQrSvgElement };
