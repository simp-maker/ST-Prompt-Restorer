// Backup file of the extension's own database: one JSON value per line, gzip when the
// browser can. Loaded only when a backup is made or read.
//   {"type":"st-prompt-restorer",...}  header
//   {"c":[key,text]} / {"wc":[key,text]}  text chunks (prompts / lorebook backups)
//   {"r":record}                       prompt record (refers to chunks)
//   {"w":meta,"b":encoded}             lorebook backup

import { decodeValue } from './chunks.js';
import { addWiBackup, importRecords, listWiBackups, readStore } from './db.js';

export async function exportBackup(onProgress = () => { }) {
    const parts = [`${JSON.stringify({ type: 'st-prompt-restorer', version: 1, at: Date.now() })}\n`];
    let records = 0;
    // Each batch becomes a Blob right away so the browser can keep it out of the JS heap.
    const add = (lines) => { if (lines.length) parts.push(new Blob([`${lines.join('\n')}\n`])); };
    await readStore('chunks', rows => add(rows.map(c => JSON.stringify({ c: [c.h, c.t] }))));
    await readStore('records', rows => { add(rows.map(r => JSON.stringify({ r }))); records += rows.length; onProgress(records); });
    await readStore('wichunks', rows => add(rows.map(c => JSON.stringify({ wc: [c.h, c.t] }))));
    const metas = new Map((await listWiBackups()).map(m => [m.id, m]));
    await readStore('wibody', rows => add(rows.filter(b => metas.has(b.id)).map(b => JSON.stringify({ w: metas.get(b.id), b: b.enc.x }))));
    let blob = new Blob(parts, { type: 'application/octet-stream' });
    if (typeof CompressionStream === 'function') {
        blob = new Blob([await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob()], { type: 'application/octet-stream' });
    }
    return { blob, records, wi: metas.size };
}

async function* lines(file) {
    const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    let stream = file.stream();
    if (head[0] === 0x1f && head[1] === 0x8b) {
        if (typeof DecompressionStream !== 'function') throw new Error('이 브라우저는 압축된 백업을 읽지 못합니다. 브라우저를 업데이트해 주세요.');
        stream = stream.pipeThrough(new DecompressionStream('gzip'));
    }
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let rest = '';
    for (;;) {
        const { done, value } = await reader.read();
        rest += done ? dec.decode() : dec.decode(value, { stream: true });
        const list = rest.split('\n');
        rest = done ? '' : list.pop();
        for (const l of list) if (l) yield l;
        if (done) return;
    }
}

/** Merges a backup into the current database; records that are already here are skipped. */
export async function importBackup(file, onProgress = () => { }) {
    const texts = new Map();
    const wiTexts = new Map();
    const result = { added: 0, skipped: 0, wi: 0 };
    let batch = [];
    let seen = 0;
    let known = null;
    const flush = async () => {
        if (!batch.length) return;
        const r = await importRecords(batch, k => texts.get(k));
        result.added += r.added;
        result.skipped += batch.length - r.added;
        batch = [];
        onProgress(result.added + result.skipped);
    };
    for await (const line of lines(file)) {
        let v;
        try { v = JSON.parse(line); } catch { v = null; }
        if (!seen++) {
            if (v?.type !== 'st-prompt-restorer') throw new Error('프롬프트 복원기 백업 파일이 아닙니다.');
            if (v.version > 1) throw new Error('더 새로운 버전에서 만든 백업입니다. 확장을 업데이트해 주세요.');
            continue;
        }
        if (!v) throw new Error('파일이 중간에 깨져 있습니다. 여기까지 읽은 기록은 저장했습니다.');
        if (v.c) texts.set(v.c[0], v.c[1]);
        else if (v.wc) wiTexts.set(v.wc[0], v.wc[1]);
        else if (v.r) {
            batch.push(v.r);
            if (batch.length >= 50) await flush();
        } else if (v.w) {
            const id = (m) => `${m.ts}|${m.kind}|${m.book}|${m.title}`;
            known ??= new Set((await listWiBackups()).map(id));
            if (known.has(id(v.w))) continue;
            const { id: _id, ...meta } = v.w;
            await addWiBackup(meta, decodeValue(v.b, k => wiTexts.get(k)));
            result.wi++;
        }
    }
    await flush();
    return result;
}
