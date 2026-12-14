// UI 公共 DOM 转义、体积格式化与防 0B 下载工具：
// 收口全工作台 8 个页签重复的 esc() 以及多槽位 Blob 保活池 / 移动端 DataURL 兼容下载通道。

export function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function formatBytes(n) {
    const b = Math.max(0, Number(n) || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

// 多槽位保活 Blob URL 池：绝不因连续点击不同导出按钮而提前 revoke 上一次的下载流，避免移动端异步落盘变 0B
const MAX_KEPT_BLOB_URLS = 10;
const BLOB_URL_TTL_MS = 15 * 60 * 1000;
const activeBlobPool = [];

export function createKeptBlobUrl(blob) {
    const url = URL.createObjectURL(blob);
    const entry = { url, timer: null };
    entry.timer = setTimeout(() => {
        const idx = activeBlobPool.indexOf(entry);
        if (idx >= 0) activeBlobPool.splice(idx, 1);
        try { URL.revokeObjectURL(entry.url); } catch { /* ignore */ }
    }, BLOB_URL_TTL_MS);
    activeBlobPool.push(entry);
    while (activeBlobPool.length > MAX_KEPT_BLOB_URLS) {
        const oldest = activeBlobPool.shift();
        if (oldest?.timer) clearTimeout(oldest.timer);
        if (oldest?.url) {
            try { URL.revokeObjectURL(oldest.url); } catch { /* ignore */ }
        }
    }
    return url;
}

export function isLikelyMobileWebView() {
    if (typeof navigator === 'undefined') return false;
    const ua = String(navigator.userAgent || '');
    const hasTauri = typeof window !== 'undefined' && Boolean(window.__TAURI__ || window.__TAURI_INTERNALS__);
    return hasTauri || /Android|iPhone|iPad|iPod|Mobile|; wv\)|WebView/i.test(ua);
}

export function triggerAnchorDownload(href, filename) {
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 2500);
}

export function triggerDownload(blob, filename) {
    const url = createKeptBlobUrl(blob);
    triggerAnchorDownload(url, filename);
    return url;
}

export function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('读取文件数据失败'));
        reader.readAsDataURL(blob);
    });
}

export async function triggerDataUrlDownload(blob, filename) {
    const dataUrl = await blobToDataUrl(blob);
    triggerAnchorDownload(dataUrl, filename);
}

export function canShareFile(blob, filename) {
    try {
        if (typeof navigator === 'undefined' || typeof navigator.share !== 'function' || typeof File === 'undefined') {
            return false;
        }
        const file = new File([blob], filename, { type: blob.type || 'application/zip' });
        return typeof navigator.canShare === 'function' ? navigator.canShare({ files: [file] }) : true;
    } catch {
        return false;
    }
}
