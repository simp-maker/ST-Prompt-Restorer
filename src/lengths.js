// How much of a prompt each source takes, in characters.

import { contentToText } from './utils.js';

const PARTS = [
    ['charDescription', '캐릭터 설명'], ['charPersonality', '성격'], ['scenarioText', '시나리오'], ['userPersona', '페르소나'],
    ['worldInfoString', '월드인포'], ['summarizeString', '요약'], ['authorsNoteString', '작가 노트'],
    ['chatVectorsString', '벡터 기억'], ['dataBankVectorsString', '데이터 뱅크'],
];

export function measurePrompt(entry) {
    const raw = entry?.rawPrompt;
    const f = entry?.fields || {};
    const chat = Array.isArray(raw);
    const texts = chat ? raw.map(m => contentToText(m?.content)) : [String(raw ?? '')];
    const total = texts.reduce((a, t) => a + t.length, 0);
    const rows = [];
    const push = (label, chars) => { if (chars > 0) rows.push({ label, chars }); };

    // Take out each known text where it really appears; what is left is the rest.
    const take = (piece) => {
        for (let i = 0; i < texts.length; i++) {
            const at = texts[i].indexOf(piece);
            if (at === -1) continue;
            texts[i] = texts[i].slice(0, at) + texts[i].slice(at + piece.length);
            return piece.length;
        }
        return 0;
    };
    for (const [key, label] of PARTS) {
        const text = typeof f[key] === 'string' ? f[key].trim() : '';
        if (!text) continue;
        // Lorebook text is spread over several places, so fall back to line by line.
        push(label, take(text) || text.split('\n').map(l => l.trim()).filter(l => l.length > 3).reduce((a, l) => a + take(l), 0));
    }
    const sum = (test) => texts.reduce((a, t, i) => a + (test(raw[i]) ? t.length : 0), 0);
    if (chat) {
        const example = (m) => /^example_/.test(m?.name || '');
        push('예시 대화', sum(example));
        push('대화: 사용자', sum(m => m?.role === 'user' && !example(m)));
        push('대화: 캐릭터', sum(m => m?.role === 'assistant' && !example(m)));
        push('프리셋과 기타 지시', sum(m => m?.role !== 'user' && m?.role !== 'assistant' && !example(m)));
    } else {
        push('대화와 나머지', texts[0].length);
    }
    rows.sort((a, b) => b.chars - a.chars);
    return { total, rows };
}
