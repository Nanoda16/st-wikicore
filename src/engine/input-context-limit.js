// 明确的上游输入上下文/请求体超限，不与输出 token 耗尽或普通 400 混淆。
export function isInputContextLimitError(err) {
    const code = String(err?.code || '').toLowerCase();
    if (['context_length_exceeded', 'context_window_exceeded', 'input_too_long', 'prompt_too_long'].includes(code)) return true;
    if (Number(err?.status) === 413) return true;
    if (err?.code && !['bad_request', 'invalid_request_error'].includes(code)) return false;
    const msg = String(err?.message || '').split(/(?:返回|原始)片段\s*[:：]/, 1)[0];
    return /maximum context length|context(?:[_ -](?:length|window))[_ -]exceeded|context (?:window|length|size).{0,40}(?:exceed|limit|too (?:large|long))|(?:exceed|too (?:large|long)).{0,40}context (?:window|length|size)|(?:input|prompt) (?:is )?too long|(?:input|prompt) tokens?.{0,40}(?:exceed|limit)|上下文.{0,16}(?:超限|超过|过长|超出)|输入(?:长度|令牌数).{0,16}(?:超过|超限|过长)/i.test(msg);
}
