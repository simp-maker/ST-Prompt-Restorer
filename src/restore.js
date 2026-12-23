// "실리에 추가": puts a stored prompt back into SillyTavern as a chat, character,
// persona or lorebook. Loaded only when the dialog is opened.
//
// Records saved since 4.2 carry `details.stSource` (the original card text, persona and
// activated lorebook entries). Older ones only have what was sent, so names are already
// filled in and all lorebook entries are one block of text.

import { contentToText, createPopup, el, safeFileName } from './utils.js';
import { restoreEntries } from './wi.js';

const TITLE = '프롬프트 복원기';

function parse(json) {
    try { return JSON.parse(json); } catch { return null; }
}

/** Everything of an entry that can be put back. Exported for tests. */
export function extract(entry) {
    const f = entry?.fields || {};
    const src = f.stSource || {};
    const raw = Array.isArray(entry?.rawPrompt) ? entry.rawPrompt : null;
    const card = parse(src.card);
    const persona = parse(src.persona);
    const wi = (src.wi || []).map(parse).filter(Boolean);
    const charName = card?.name || entry?.meta?.charName || String(entry?.key || '').match(/^(.*?) - \d{4}-/)?.[1] || '';
    const messages = (raw || [])
        .filter(m => m?.role === 'user' || m?.role === 'assistant' || m?.role === 'system')
        .map(m => ({ role: m.role, name: m.name || '', text: contentToText(m.content) }))
        .filter(m => m.text.trim() && !/^example_/.test(m.name));
    return {
        exact: !!src.card,
        messages,
        card: card || {
            name: charName,
            description: f.charDescription || '',
            personality: f.charPersonality || '',
            scenario: f.scenarioText || '',
            mes_example: f.examplesString || '',
            first_mes: '',
        },
        persona: persona || { name: entry?.meta?.userName || '', description: f.userPersona || '' },
        wi,
        wiText: wi.length ? '' : String(f.worldInfoString || '').trim(),
    };
}

async function post(url, body) {
    const ctx = SillyTavern.getContext();
    const form = body instanceof FormData;
    const res = await fetch(url, {
        method: 'POST',
        headers: ctx.getRequestHeaders(form ? { omitContentType: true } : undefined),
        body: form ? body : JSON.stringify(body),
        cache: 'no-cache',
    });
    if (!res.ok) throw new Error(`서버 오류 ${res.status}`);
    return res;
}

/** The picture is not part of a record; reuse the original character's if it still exists. */
async function imageBlob(url) {
    try {
        const res = await fetch(url);
        const blob = res.ok ? await res.blob() : null;
        return blob?.type.startsWith('image/') ? blob : null;
    } catch { return null; }
}

async function addCharacter(card, name, avatar) {
    const form = new FormData();
    form.append('ch_name', name);
    for (const k of ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version']) {
        form.append(k, card[k] || '');
    }
    form.append('tags', (card.tags || []).join(','));
    for (const g of card.alternate_greetings || []) form.append('alternate_greetings', g);
    if (card.depth_prompt?.prompt) {
        form.append('depth_prompt_prompt', card.depth_prompt.prompt);
        form.append('depth_prompt_depth', String(card.depth_prompt.depth ?? 4));
        form.append('depth_prompt_role', card.depth_prompt.role || 'system');
    }
    const blob = avatar ? await imageBlob(`/characters/${encodeURIComponent(avatar)}`) : null;
    if (blob) form.append('avatar', blob, 'avatar.png');
    const file = (await (await post('/api/characters/create', form)).text()).trim();
    await SillyTavern.getContext().getCharacters();
    return file;
}

async function addPersona(persona, name) {
    const ctx = SillyTavern.getContext();
    const id = `${Date.now()}-${name.replace(/[^a-zA-Z0-9]/g, '')}.png`;
    const form = new FormData();
    form.append('avatar', await imageBlob('/img/user-default.png'), 'avatar.png');
    form.append('overwrite_name', id);
    await post('/api/avatars/upload', form);
    const pu = ctx.powerUserSettings;
    pu.personas[id] = name;
    pu.persona_descriptions[id] = {
        description: persona.description || '',
        position: persona.position ?? 0,
        depth: persona.depth ?? 2,
        role: persona.role ?? 0,
        lorebook: '',
        title: '',
    };
    ctx.saveSettingsDebounced();
    try { await (await import('../../../../personas.js')).getUserAvatars(true, id); } catch { /* shown after a reload */ }
}

async function addChat(messages, { avatar, charName, userName, ts }) {
    const ctx = SillyTavern.getContext();
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}@${p(d.getHours())}h${p(d.getMinutes())}m${p(d.getSeconds())}s`;
    const fileName = `${safeFileName(charName).slice(0, 60)} - ${stamp} 복원`;
    const base = (ts > 1e12 ? ts : Date.now()) - messages.length * 1000;
    const chat = [{ chat_metadata: {}, user_name: userName, character_name: charName }];
    messages.forEach((m, i) => chat.push({
        name: m.role === 'user' ? userName : charName,
        is_user: m.role === 'user',
        is_system: m.role === 'system',
        send_date: new Date(base + i * 1000).toISOString(),
        mes: m.text,
        extra: {},
    }));
    await post('/api/chats/save', { ch_name: charName, file_name: fileName, avatar_url: avatar, chat });
    return { fileName, index: ctx.characters.findIndex(c => c.avatar === avatar) };
}

async function openChat(avatar, fileName) {
    let ctx = SillyTavern.getContext();
    await ctx.selectCharacterById(ctx.characters.findIndex(c => c.avatar === avatar));
    ctx = SillyTavern.getContext();
    // While a reply is being generated ST refuses to switch: never open the file on another character.
    if (ctx.groupId || ctx.characters[ctx.characterId]?.avatar !== avatar) return false;
    await ctx.openCharacterChat(fileName);
    return true;
}

/**
 * @param {object} entry normalized history entry
 * @param {{ theme: string, closeAll: () => Promise<void> }} opts
 */
export async function openRestoreDialog(entry, { theme, closeAll }) {
    const ctx = SillyTavern.getContext();
    const data = extract(entry);
    const field = (label, control) => el('label', { class: 'pr-r-field' }, el('span', {}, label), control);
    const input = (value, attrs = {}) => { const i = el('input', { class: 'pr-input', type: 'text', ...attrs }); i.value = value; return i; };
    const check = (label, on) => { const i = el('input', { type: 'checkbox' }); i.checked = on; return [i, el('label', { class: 'pr-toggle' }, i, el('span', { class: 'pr-toggle-ui' }), el('span', {}, label))]; };
    const preview = (get) => {
        const box = el('details', { class: 'pr-desc' }, el('summary', {}, el('i', { class: 'fa-solid fa-chevron-right', 'aria-hidden': 'true' }), '내용 보기'));
        const text = el('div', { class: 'pr-desc-text' });
        box.append(text);
        const draw = () => { if (box.open) text.textContent = get(); };
        box.addEventListener('toggle', draw);
        return [box, draw];
    };
    const section = (label, note, enabled, on, ...body) => {
        const [box, head] = check(label, enabled && on);
        box.disabled = !enabled;
        const inner = el('div', { class: 'pr-r-body' }, body);
        const sync = () => { inner.hidden = !box.checked; };
        box.addEventListener('change', () => { sync(); update(); });
        sync();
        const node = el('section', { class: `pr-r-sec${enabled ? '' : ' off'}` }, el('div', { class: 'pr-r-head' }, head, el('span', { class: 'pr-muted' }, note)), inner);
        return { node, get on() { return box.checked; } };
    };

    // ---------- chat
    const origAvatar = entry.meta?.avatar && ctx.characters.some(c => c.avatar === entry.meta.avatar)
        ? entry.meta.avatar
        : ctx.characters.find(c => c.name === data.card.name)?.avatar || '';
    const target = el('select', { class: 'pr-input' });
    target.append(el('option', { value: '' }, '캐릭터를 고르세요'), el('option', { value: '+new' }, '아래에서 새로 추가하는 봇'));
    for (const c of [...ctx.characters].sort((a, b) => a.name.localeCompare(b.name))) target.append(el('option', { value: c.avatar }, c.name));
    target.value = origAvatar;
    const [sysBox, sysToggle] = check('system 메시지도 넣기', false);
    const [openBox, openToggle] = check('추가한 뒤 이 채팅 열기', true);
    const skipHead = input('0', { type: 'number', min: '0' });
    const skipTail = input('0', { type: 'number', min: '0' });
    const picked = () => {
        const all = data.messages.filter(m => sysBox.checked || m.role !== 'system');
        const a = Math.max(0, Number(skipHead.value) || 0);
        const b = Math.max(0, Number(skipTail.value) || 0);
        return all.slice(a, Math.max(a, all.length - b));
    };
    const edge = el('div', { class: 'pr-r-edge' });
    const short = (m) => `${m.role === 'user' ? '사용자' : m.role === 'assistant' ? '캐릭터' : 'system'}: ${m.text.replace(/\s+/g, ' ').slice(0, 90)}`;
    const chatMessages = data.messages.filter(m => m.role !== 'system');
    const chat = section('채팅', chatMessages.length ? `메시지 ${chatMessages.length}개` : '대화를 나눌 수 없는 형식이라 추가할 수 없습니다', chatMessages.length > 0, true,
        field('넣을 캐릭터', target),
        el('div', { class: 'pr-r-row' }, field('앞에서 뺄 개수', skipHead), field('뒤에서 뺄 개수', skipTail)),
        edge,
        el('div', { class: 'pr-r-row' }, sysToggle, openToggle),
        el('div', { class: 'pr-hint' }, '프리셋이 끼워 넣은 지시문이 처음이나 끝에 섞여 있으면 개수로 빼세요. 이 프롬프트에 대한 답장과, 길이 때문에 잘린 앞 대화는 들어 있지 않습니다.'));

    // ---------- character
    const c = data.card;
    const cardParts = [['설명', c.description], ['성격', c.personality], ['시나리오', c.scenario], ['첫 메시지', c.first_mes], ['예시 대화', c.mes_example]].filter(x => x[1]);
    const botName = input(c.name);
    const [botView] = preview(() => cardParts.map(([k, v]) => `[${k}]\n${v}`).join('\n\n'));
    const bot = section('봇', cardParts.length ? cardParts.map(x => x[0]).join(', ') : '저장된 캐릭터 정보가 없습니다', cardParts.length > 0, !origAvatar && cardParts.length > 0,
        field('이름', botName), botView,
        el('div', { class: 'pr-hint' }, `새 캐릭터로 추가하고 기존 캐릭터는 바꾸지 않습니다. ${data.exact ? '' : '첫 메시지는 이 기록에 없습니다. '}그림은 ${origAvatar ? '원래 캐릭터 것을 씁니다.' : '기본 그림이 들어갑니다.'}`));

    // ---------- persona
    const personaName = input(data.persona.name);
    const [personaView] = preview(() => data.persona.description);
    const persona = section('페르소나', data.persona.description ? `${data.persona.description.length.toLocaleString()}자` : '저장된 페르소나 설명이 없습니다', !!data.persona.description, false,
        field('이름', personaName), personaView);

    // ---------- lorebook
    const books = ctx.getWorldInfoNames?.() ?? [];
    const bookSel = el('select', { class: 'pr-input' }, el('option', { value: '' }, '새 북 만들기'), books.map(n => el('option', { value: n }, n)));
    let bookBase = `${data.card.name || '복원'} 로어북`;
    for (let n = 2; books.includes(bookBase); n++) bookBase = `${data.card.name || '복원'} 로어북 ${n}`;
    const bookName = input(bookBase);
    const bookNameField = field('새 북 이름', bookName);
    const [splitBox, splitToggle] = check('빈 줄마다 다른 엔트리로 나누기', false);
    const wiEntries = () => {
        if (data.wi.length) return data.wi;
        const parts = splitBox.checked ? data.wiText.split(/\n\s*\n/).map(t => t.trim()).filter(Boolean) : [data.wiText];
        return parts.map((content, i) => ({ comment: `복원 ${i + 1}: ${content.split('\n')[0].slice(0, 40)}`, key: [], content, constant: true }));
    };
    const [wiView, drawWi] = preview(() => wiEntries().map(e => `[${e.comment || e.key?.join(', ') || '제목 없음'}]\n${e.content}`).join('\n\n'));
    const hasWi = data.wi.length > 0 || !!data.wiText;
    const wi = section('로어북', data.wi.length ? `발동한 엔트리 ${data.wi.length}개` : data.wiText ? `${data.wiText.length.toLocaleString()}자, 엔트리 구분 없음` : '이 프롬프트에 들어간 월드인포가 없습니다', hasWi, false,
        field('넣을 곳', bookSel), bookNameField,
        data.wi.length ? null : splitToggle, wiView,
        el('div', { class: 'pr-hint' }, data.wi.length
            ? '이때 발동한 엔트리만 들어 있습니다. 이미 같은 내용이 있는 엔트리는 건너뜁니다.'
            : '4.2 이전 기록이라 제목과 키가 없습니다. 항상 켜진 엔트리로 넣으니 키는 직접 채워 주세요.'));

    // ---------- footer
    const status = el('div', { class: 'pr-r-status', role: 'status' });
    const go = el('button', { class: 'pr-btn pr-btn-primary', type: 'button' }, '실리에 추가');
    const root = el('div', { class: 'pr-root pr-restore-dlg' },
        el('h3', { class: 'pr-title' }, '실리에 추가'),
        el('div', { class: 'pr-r-list' }, chat.node, bot.node, persona.node, wi.node),
        el('div', { class: 'pr-r-foot' }, status, go));
    root.classList.add(`pr-theme-${theme}`);

    function update() {
        const list = picked();
        edge.replaceChildren(...(list.length
            ? [el('div', {}, `첫 메시지 · ${short(list[0])}`), el('div', {}, `끝 메시지 · ${short(list[list.length - 1])}`), el('div', { class: 'pr-muted' }, `모두 ${list.length}개를 넣습니다`)]
            : ['남은 메시지가 없습니다']));
        target.options[1].disabled = !bot.on;
        if (bot.on && !target.value) target.value = '+new';
        if (!bot.on && target.value === '+new') target.value = origAvatar;
        bookNameField.hidden = !!bookSel.value;
        drawWi();
        let problem = '';
        if (chat.on && !target.value) problem = '채팅을 넣을 캐릭터를 고르세요.';
        else if (chat.on && !list.length) problem = '채팅에 넣을 메시지가 없습니다.';
        else if (bot.on && !botName.value.trim()) problem = '봇 이름을 쓰세요.';
        else if (persona.on && !personaName.value.trim()) problem = '페르소나 이름을 쓰세요.';
        else if (wi.on && !bookSel.value && !bookName.value.trim()) problem = '로어북 이름을 쓰세요.';
        else if (wi.on && !bookSel.value && books.includes(bookName.value.trim())) problem = '같은 이름의 로어북이 이미 있습니다.';
        go.disabled = !!problem || !(chat.on || bot.on || persona.on || wi.on);
        status.textContent = problem;
        status.dataset.tone = '';
    }
    root.addEventListener('input', update);
    update();

    const popup = createPopup(root, theme, { large: false });
    popup.dlg.classList.add('pr-popup-small');

    go.addEventListener('click', async () => {
        go.disabled = true;
        const done = [];
        const failed = [];
        let opened = null;
        // One failure must not lose the rest, and must be reported by name.
        const step = async (label, fn) => {
            status.textContent = `${label} 추가하는 중…`;
            try { done.push(await fn()); return true; } catch (e) { console.error('[PromptRestorer]', label, e); failed.push(`${label}: ${e?.message ?? e}`); return false; }
        };
        let newAvatar = '';
        if (bot.on) await step('봇', async () => { newAvatar = await addCharacter(c, botName.value.trim(), origAvatar); return `봇 "${botName.value.trim()}"`; });
        if (persona.on) await step('페르소나', async () => { await addPersona(data.persona, personaName.value.trim()); return `페르소나 "${personaName.value.trim()}"`; });
        if (wi.on) {
            await step('로어북', async () => {
                const book = bookSel.value || bookName.value.trim();
                const r = await restoreEntries(wiEntries(), book);
                return `로어북 "${book}" 엔트리 ${r.added}개${r.skipped ? ` (${r.skipped}개는 이미 있음)` : ''}`;
            });
        }
        if (chat.on) {
            const avatar = target.value === '+new' ? newAvatar : target.value;
            await step('채팅', async () => {
                if (!avatar) throw new Error('봇을 추가하지 못해 넣을 곳이 없습니다');
                const charName = SillyTavern.getContext().characters.find(x => x.avatar === avatar)?.name || data.card.name;
                const r = await addChat(picked(), { avatar, charName, userName: data.persona.name || ctx.name1 || 'User', ts: entry.ts });
                if (openBox.checked) opened = { avatar, fileName: r.fileName };
                return `"${charName}"의 채팅`;
            });
        }
        if (done.length) toastr.success(done.join('\n'), `${TITLE}: 추가했습니다`, { escapeHtml: true });
        if (failed.length) {
            status.textContent = `추가하지 못했습니다. ${failed.join(' / ')}`;
            status.dataset.tone = 'error';
            return;
        }
        await popup.completeCancelled();
        if (opened) {
            await closeAll();
            if (!await openChat(opened.avatar, opened.fileName)) toastr.info('지금은 채팅을 바꿀 수 없습니다. 채팅 관리에서 "복원"이 붙은 채팅을 여세요.', TITLE);
        }
    });
    await popup.show();
}
