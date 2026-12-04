/**
 * 后端接口封装。
 *
 * 页面可能被挂在三种路径下（/page/dashboard、/api/ui、/files/static/*），
 * 因此 BASE 通过剥离最后一段已知前缀来推断，接口统一挂在 BASE + '/api'。
 */

import { noteServerTime } from './server-clock';

const BASE = location.pathname.replace(/\/(page|files|api)\/.*$/, '');
export const API_BASE = `${BASE}/api`;

const PWD_KEY = 'napcat-group-manager-pwd';

/** 未通过密码校验（HTTP 401） */
export class NeedPasswordError extends Error {
    constructor() {
        super('需要访问密码');
        this.name = 'NeedPasswordError';
    }
}

export function savedPassword(): string {
    try {
        return localStorage.getItem(PWD_KEY) || '';
    } catch {
        return '';
    }
}

export function savePassword(value: string): void {
    try {
        if (value) localStorage.setItem(PWD_KEY, value);
        else localStorage.removeItem(PWD_KEY);
    } catch {
        /* 隐私模式下忽略 */
    }
}

export interface RequestOptions {
    method?: 'GET' | 'POST';
    body?: unknown;
}

interface ApiEnvelope<T> {
    code?: number;
    data?: T;
    message?: string;
}

/** 带鉴权头下载文件并触发浏览器存盘（a[download] 不能带 header，所以走 fetch + Blob） */
export async function downloadFile(path: string, fallbackName: string): Promise<void> {
    const headers: Record<string, string> = {};
    const pwd = savedPassword();
    if (pwd) headers['x-plugin-password'] = pwd;

    const res = await fetch(API_BASE + path, { headers });
    if (res.status === 401) throw new NeedPasswordError();
    if (!res.ok) {
        let message = `HTTP ${res.status}`;
        try {
            const json = (await res.json()) as ApiEnvelope<unknown>;
            if (json?.message) message = json.message;
        } catch {
            /* 非 JSON 响应，沿用状态码 */
        }
        throw new Error(message);
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fallbackName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const pwd = savedPassword();
    if (pwd) headers['x-plugin-password'] = pwd;

    // t1/t4 只用来算往返耗时，配合响应头里的 x-server-time 校准服务端时钟
    const t1 = Date.now();
    const res = await fetch(API_BASE + path, {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const t4 = Date.now();
    noteServerTime(Number(res.headers.get('x-server-time')), t1, t4);

    if (res.status === 401) throw new NeedPasswordError();

    let json: ApiEnvelope<T> = { code: -1, message: `HTTP ${res.status}` };
    try {
        json = (await res.json()) as ApiEnvelope<T>;
    } catch {
        /* 非 JSON 响应，保留默认值 */
    }

    if (json && json.code === 0) return json.data as T;
    throw new Error(json?.message || '请求失败');
}

/* ---------------- 大文件分片上传 ---------------- */

/**
 * NapCat WebUI 的 express.json() 用默认 100kb 上限，超出的请求体在进入插件路由前
 * 就被拒掉（页面上只看到 "An unknown error occurred."）。备份会随群数/成员数增长，
 * 超过这个量级时必须切成小片上传。
 */
const CHUNK_BYTES = 32 * 1024;
/** 小于这个体积直接一次 POST，省掉多次往返 */
const SINGLE_POST_LIMIT = 48 * 1024;

function toBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

function newUploadId(): string {
    const cryptoObj = globalThis.crypto as Crypto | undefined;
    if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface RestoreBackupResult {
    restored: string[];
    snapshot: string;
}

/** 恢复备份：小备份单次提交，大备份切片上传后由服务端拼回 */
export async function restoreBackupContent(content: string): Promise<RestoreBackupResult> {
    const bytes = new TextEncoder().encode(content);
    if (bytes.length <= SINGLE_POST_LIMIT) {
        return request<RestoreBackupResult>('/backup/import', { method: 'POST', body: { content } });
    }

    const total = Math.ceil(bytes.length / CHUNK_BYTES);
    const uploadId = newUploadId();
    let result: RestoreBackupResult = { restored: [], snapshot: '' };
    for (let index = 0; index < total; index++) {
        const chunk = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
        result = await request<RestoreBackupResult>('/backup/import/chunk', {
            method: 'POST',
            body: { uploadId, index, total, data: toBase64(chunk) },
        });
    }
    return result;
}
