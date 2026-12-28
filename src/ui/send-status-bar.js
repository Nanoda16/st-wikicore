// 输入栏发送进度与实时等待计时条：
// 展示 WikiCore 记忆检索 -> 排序拼装 -> 等待回复中 / 输出中 的实时阶段链与精确等待秒数。
// 默认紧贴酒馆 #send_form 正上方挂载，零侵入顶栏，兼容 SillyTavern 与手机端 TauriTavern。

const ACTIVE_PHASES = new Set(['starting', 'retrieve', 'decision', 'assemble', 'waiting', 'streaming']);

export function formatElapsedSeconds(ms) {
    const safeMs = Math.max(0, Number(ms) || 0);
    const totalSec = safeMs / 1000;
    if (totalSec < 60) {
        return `${totalSec.toFixed(1)}s`;
    }
    const mins = Math.floor(totalSec / 60);
    const rem = totalSec - mins * 60;
    const remStr = rem < 10 ? `0${rem.toFixed(1)}` : rem.toFixed(1);
    return `${mins}m ${remStr}s`;
}

function formatCompactTokens(tokens) {
    const n = Number(tokens) || 0;
    if (n <= 0) return '';
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

export function buildStatusSteps(state) {
    const { phase, usedRetrieval, meta } = state;
    if (phase === 'idle') return [];

    if (phase === 'starting') {
        return [{ label: '准备检索中', status: 'active' }];
    }

    if (phase === 'retrieve') {
        return [{ label: '检索记忆中', status: 'active' }];
    }

    if (phase === 'decision') {
        return [
            { label: '检索记忆', status: 'done' },
            { label: '决策梳理中', status: 'active' }
        ];
    }

    if (phase === 'assemble') {
        return [
            { label: '检索记忆', status: 'done' },
            { label: '排序拼装中', status: 'active' }
        ];
    }

    const prefix = usedRetrieval
        ? [
            { label: '检索记忆', status: 'done' },
            { label: '排序拼装', status: 'done' }
        ]
        : (meta?.degraded ? [{ label: '检索降级', status: 'warn' }] : []);

    if (phase === 'waiting') {
        return [...prefix, { label: '等待回复中', status: 'active' }];
    }

    if (phase === 'streaming') {
        return [...prefix, { label: '正在输出中', status: 'active' }];
    }

    if (phase === 'done') {
        return [...prefix, { label: '回复完成', status: 'done' }];
    }

    if (phase === 'stopped') {
        return [...prefix, { label: meta?.reason === 'timeout' ? '等待超时' : '已中止', status: 'warn' }];
    }

    return [];
}

export function buildMetaText(state) {
    const parts = [];
    if (typeof state.ttftMs === 'number' && state.ttftMs >= 0) {
        parts.push(`首字 ${formatElapsedSeconds(state.ttftMs)}`);
    }
    if (!state.meta?.bypassed && Number(state.meta?.hitCount) > 0) {
        const tokStr = formatCompactTokens(state.meta?.totalTokens);
        parts.push(tokStr ? `${state.meta.hitCount}条·${tokStr} tok` : `${state.meta.hitCount}条`);
    }
    return parts.join(' · ');
}

export function createSendStatusController({
    now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    tickIntervalMs = 100,
    waitingFallbackMs = 280,
    autoHideDoneMs = 4200,
    autoHideStopMs = 3000,
    maxRunMs = 600000,
    onChange = null
} = {}) {
    let enabled = true;
    let showSendStatusBar = true;
    let theme = 'auto';

    let runId = 0;
    let phase = 'idle';
    let startedAt = 0;
    let endedAt = null;
    let ttftMs = null;
    let usedRetrieval = false;
    let meta = {};

    let tickTimer = null;
    let fallbackTimer = null;
    let hideTimer = null;

    function clearTimers() {
        if (tickTimer !== null) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
        if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
        }
        if (hideTimer !== null) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
    }

    function clearFallbackTimer() {
        if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
        }
    }

    function isActive() {
        return ACTIVE_PHASES.has(phase);
    }

    function isAllowed() {
        return Boolean(enabled && showSendStatusBar);
    }

    function getElapsedMs() {
        if (phase === 'idle' || startedAt <= 0) return 0;
        const end = endedAt !== null ? endedAt : now();
        return Math.max(0, end - startedAt);
    }

    function getTone() {
        if (phase === 'done') return 'ok';
        if (phase === 'stopped') return 'warn';
        if (phase === 'idle') return 'idle';
        return 'running';
    }

    function getState() {
        const elapsedMs = getElapsedMs();
        const raw = {
            runId,
            visible: phase !== 'idle',
            active: isActive(),
            phase,
            tone: getTone(),
            theme,
            startedAt,
            endedAt,
            ttftMs,
            elapsedMs,
            elapsedText: formatElapsedSeconds(elapsedMs),
            usedRetrieval,
            meta: { ...meta }
        };
        return {
            ...raw,
            steps: buildStatusSteps(raw),
            metaText: buildMetaText(raw)
        };
    }

    function emit(tickOnly = false) {
        if (typeof onChange === 'function') {
            onChange(getState(), { tickOnly });
        }
    }

    function startTickLoop(currentRunId) {
        if (tickTimer !== null) clearInterval(tickTimer);
        tickTimer = setInterval(() => {
            if (currentRunId !== runId || !isActive()) {
                clearInterval(tickTimer);
                tickTimer = null;
                return;
            }
            if (maxRunMs > 0 && getElapsedMs() >= maxRunMs) {
                finish('stopped', { reason: 'timeout' });
                return;
            }
            emit(true);
        }, tickIntervalMs);
    }

    function setConfig(cfg = {}) {
        if (typeof cfg.enabled === 'boolean') enabled = cfg.enabled;
        if (typeof cfg.showSendStatusBar === 'boolean') showSendStatusBar = cfg.showSendStatusBar;
        if (typeof cfg.theme === 'string' && cfg.theme) theme = cfg.theme;

        if (!isAllowed() && phase !== 'idle') {
            hide();
            return;
        }
        emit(false);
    }

    function start({ stage = 'starting', meta: initMeta = {} } = {}) {
        if (!isAllowed()) return false;

        // 同一轮已处于运行态：保持原始 startedAt 连续计时，仅推进阶段与合并元信息
        if (isActive()) {
            if (stage && stage !== 'starting') {
                setStage(stage, initMeta);
            }
            return true;
        }

        clearTimers();
        runId += 1;
        const myRunId = runId;
        phase = stage || 'starting';
        startedAt = now();
        endedAt = null;
        ttftMs = null;
        usedRetrieval = stage === 'retrieve' || stage === 'assemble';
        meta = { ...initMeta };

        startTickLoop(myRunId);

        // 若仅有 GENERATION_STARTED 而宿主未走到 interceptor（如空聊天/特殊快捷生成），自动平滑切入等待回复中
        if (phase === 'starting' && waitingFallbackMs > 0) {
            fallbackTimer = setTimeout(() => {
                fallbackTimer = null;
                if (myRunId === runId && phase === 'starting') {
                    phase = 'waiting';
                    emit(false);
                }
            }, waitingFallbackMs);
        }

        emit(false);
        return true;
    }

    function setStage(stage, detail = {}) {
        if (!isAllowed()) return false;
        if (!stage) return false;

        // 流式阶段幂等短路：首字以后不再重复触发渲染
        if (stage === 'streaming' && phase === 'streaming') {
            return true;
        }

        // 若未经历 GENERATION_STARTED，从拦截器直接拉起本轮计时
        if (!isActive()) {
            return start({ stage, meta: detail });
        }

        clearFallbackTimer();

        if (stage === 'retrieve' || stage === 'assemble') {
            usedRetrieval = true;
        }

        if (stage === 'streaming' && ttftMs === null) {
            ttftMs = getElapsedMs();
        }

        phase = stage;
        meta = { ...meta, ...detail };
        emit(false);
        return true;
    }

    function finish(outcome = 'done', detail = {}) {
        if (!isActive()) return false;

        clearTimers();
        const myRunId = runId;
        endedAt = now();
        phase = outcome === 'stopped' ? 'stopped' : 'done';
        meta = { ...meta, ...detail };
        emit(false);

        const delay = phase === 'stopped' ? autoHideStopMs : autoHideDoneMs;
        if (delay > 0) {
            hideTimer = setTimeout(() => {
                hideTimer = null;
                if (myRunId === runId && !isActive()) {
                    hide();
                }
            }, delay);
        }
        return true;
    }

    function hide() {
        clearTimers();
        if (phase === 'idle') return;
        phase = 'idle';
        startedAt = 0;
        endedAt = null;
        ttftMs = null;
        usedRetrieval = false;
        meta = {};
        emit(false);
    }

    function destroy() {
        clearTimers();
        phase = 'idle';
    }

    return {
        setConfig,
        start,
        setStage,
        finish,
        hide,
        reset: hide,
        destroy,
        getState,
        isActive
    };
}

export function mountSendStatusBar({ container = null, settingsStore = null } = {}) {
    const bar = document.createElement('div');
    bar.id = 'st-wikicore-send-status';
    bar.className = 'wc-send-status';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    bar.hidden = true;

    const mainWrap = document.createElement('div');
    mainWrap.className = 'wc-send-status-main';

    const dotEl = document.createElement('span');
    dotEl.className = 'wc-send-dot';
    dotEl.dataset.tone = 'idle';

    const brandEl = document.createElement('span');
    brandEl.className = 'wc-send-brand';
    brandEl.textContent = 'WikiCore';

    const sepEl = document.createElement('span');
    sepEl.className = 'wc-send-sep';
    sepEl.textContent = '：';

    const stepsEl = document.createElement('span');
    stepsEl.className = 'wc-send-steps';

    const metaEl = document.createElement('span');
    metaEl.className = 'wc-send-meta';
    metaEl.hidden = true;

    mainWrap.append(dotEl, brandEl, sepEl, stepsEl, metaEl);

    const rightWrap = document.createElement('div');
    rightWrap.className = 'wc-send-status-right';

    const timerEl = document.createElement('span');
    timerEl.className = 'wc-send-timer';
    timerEl.textContent = '0.0s';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wc-send-close';
    closeBtn.setAttribute('aria-label', '收起状态提示');
    closeBtn.title = '收起';
    closeBtn.textContent = '×';

    rightWrap.append(timerEl, closeBtn);
    bar.append(mainWrap, rightWrap);

    function ensureMounted() {
        if (container) {
            bar.classList.remove('wc-send-status-floating');
            if (bar.parentElement !== container) {
                container.appendChild(bar);
            }
            return true;
        }

        // 优先紧贴酒馆输入表单 #send_form 正上方挂载（独立于 #qr--bar，兼容 QR 助手）
        const sendForm = document.querySelector('#send_form');
        if (sendForm && sendForm.parentElement) {
            bar.classList.remove('wc-send-status-floating');
            if (bar.parentElement !== sendForm.parentElement || bar.nextElementSibling !== sendForm) {
                sendForm.parentElement.insertBefore(bar, sendForm);
            }
            return true;
        }

        const formSheld = document.querySelector('#form_sheld');
        if (formSheld) {
            bar.classList.remove('wc-send-status-floating');
            if (bar.parentElement !== formSheld) {
                formSheld.prepend(bar);
            }
            return true;
        }

        const textarea = document.querySelector('#send_textarea, textarea[id*="send"]');
        const fallbackAnchor = textarea?.closest('form') || textarea?.parentElement;
        if (fallbackAnchor && fallbackAnchor.parentElement) {
            bar.classList.remove('wc-send-status-floating');
            if (bar.parentElement !== fallbackAnchor.parentElement || bar.nextElementSibling !== fallbackAnchor) {
                fallbackAnchor.parentElement.insertBefore(bar, fallbackAnchor);
            }
            return true;
        }

        // 最终兜底：底部轻悬浮，确保任何魔改宿主或移动端壳子都能稳定看见等待秒数
        bar.classList.add('wc-send-status-floating');
        if (bar.parentElement !== document.body && document.body) {
            document.body.appendChild(bar);
        }
        return Boolean(bar.isConnected);
    }

    let lastRenderSig = '';

    function render(state, { tickOnly = false } = {}) {
        bar.setAttribute('data-wc-theme', state.theme || 'auto');

        if (!state.visible) {
            bar.hidden = true;
            lastRenderSig = '';
            return;
        }

        ensureMounted();
        bar.hidden = false;
        timerEl.textContent = state.elapsedText;

        if (tickOnly) return;

        const sig = `${state.phase}|${state.tone}|${state.metaText}|${state.steps.map((s) => `${s.label}:${s.status}`).join(',')}`;
        if (sig === lastRenderSig) return;
        lastRenderSig = sig;

        bar.dataset.phase = state.phase;
        bar.dataset.tone = state.tone;
        dotEl.dataset.tone = state.tone;

        const frag = document.createDocumentFragment();
        state.steps.forEach((step, idx) => {
            if (idx > 0) {
                const arrow = document.createElement('span');
                arrow.className = 'wc-send-arrow';
                arrow.textContent = '→';
                frag.appendChild(arrow);
            }
            const chip = document.createElement('span');
            chip.className = 'wc-send-step';
            chip.dataset.status = step.status;
            chip.textContent = step.label;
            frag.appendChild(chip);
        });
        stepsEl.replaceChildren(frag);

        if (state.metaText) {
            metaEl.textContent = state.metaText;
            metaEl.hidden = false;
        } else {
            metaEl.textContent = '';
            metaEl.hidden = true;
        }
    }

    const controller = createSendStatusController({
        onChange: render
    });

    const initial = settingsStore?.get?.();
    if (initial) {
        controller.setConfig({
            enabled: initial.enabled !== false,
            showSendStatusBar: initial.showSendStatusBar !== false,
            theme: initial.theme || 'auto'
        });
    }

    closeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        controller.hide();
    });

    // 完成后轻点整条状态栏可立即收起；运行中点击不误关闭
    bar.addEventListener('click', () => {
        const cur = controller.getState();
        if (cur.visible && !cur.active) {
            controller.hide();
        }
    });

    return {
        element: bar,
        controller,
        ensureMounted,
        updateConfig: (cfg) => controller.setConfig(cfg),
        start: (opts) => controller.start(opts),
        setStage: (stage, detail) => controller.setStage(stage, detail),
        finish: (outcome, detail) => controller.finish(outcome, detail),
        hide: () => controller.hide(),
        reset: () => controller.reset(),
        getState: () => controller.getState(),
        destroy: () => {
            controller.destroy();
            bar.remove();
        }
    };
}
