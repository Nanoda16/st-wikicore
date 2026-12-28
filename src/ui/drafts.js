// 草稿只留在当前工作台会话中，保存成功后由调用方清除。
export function createDrafts() {
    const saved = new Map();
    function bind(field, key) {
        const prop = field.type === 'checkbox' ? 'checked' : 'value';
        const original = field[prop];
        const draft = saved.get(key);
        if (draft) field[prop] = draft.value;
        field.addEventListener('input', () => {
            if (field[prop] === original) saved.delete(key);
            else saved.set(key, { value: field[prop], base: original });
        });
        return {
            restored: !!draft,
            canSave: () => !draft || draft.base === original || field[prop] === original ||
                window.confirm('保存前原内容已更新。是否使用当前草稿覆盖新版内容？'),
            clear: () => saved.delete(key)
        };
    }
    return { bind, has: key => saved.has(key) };
}
