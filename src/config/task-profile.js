import { classifyApiProfile } from './defaults.js';
import { resolveDecisionProtocol } from './profile-protocol.js';

// 只在读取时投影本轮连接配置。不要把宿主选择写回本地接口或传给专用协议。
export function resolveTaskProfile(api, task, overrideId = '') {
    const profiles = api?.profiles || [];
    const active = api?.activeProfiles || {};
    const byId = id => id && profiles.find(p => p.id === id);
    let profile;
    if (task === 'embedding' || task === 'decision') {
        profile = byId(active[task]) || null;
        if (task === 'embedding' || resolveDecisionProtocol(profile) !== 'openai_chat') return profile;
    } else {
        const chats = profiles.filter(p => classifyApiProfile(p, active) === 'chat');
        const bound = id => id && chats.find(p => p.id === id);
        profile = bound(overrideId) || bound(active[task]) || bound(active.extract) || chats[0] || null;
    }
    if (!profile || api.connectionMode !== 'st_profile') return profile;
    const stProfileId = String(api.stProfileId || '').trim() || profile.stProfileId || '';
    return { ...profile, stProfileId };
}
