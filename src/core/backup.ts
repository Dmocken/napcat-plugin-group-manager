/**
 * 数据备份与恢复
 *
 * 备份 = data 目录下的全部 .json（config + 各业务数据），不含日志文件。
 * 也不含 WebUI 访问密码：导出时把 config.json 里的 webui_password 剔除，
 * 恢复时再写回「当前」密码，避免备份泄露密码、也避免恢复后密码被清空/改回旧值。
 * 恢复会覆盖现有 .json；恢复前先把当前数据快照到 data/backups/ 便于回滚。
 * 恢复后刷新内存里的配置与缓存，避免要重启插件才生效。
 */

import fs from 'node:fs';
import path from 'node:path';

import { resetGroupManagersCache } from '../services/group-managers';
import { getGlobal, loadStore } from './state';
import { getDataDir, listDataFiles, readDataText, writeDataText } from './store';

export const BACKUP_TYPE = 'napcat-plugin-group-manager/backup';
export const BACKUP_VERSION = 1;

export interface BackupBundle {
    type: string;
    version: number;
    exportedAt: number;
    exportedAtText: string;
    /** 文件名 → 文件原始文本 */
    files: Record<string, string>;
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function stamp(): string {
    const d = new Date();
    return (
        `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-` +
        `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
    );
}

/** 从 config.json 文本里删掉访问密码（备份不保存密码） */
function stripPassword(text: string): string {
    try {
        const obj = JSON.parse(text) as Record<string, unknown>;
        const global = obj?.global;
        if (global && typeof global === 'object' && !Array.isArray(global)) {
            delete (global as Record<string, unknown>).webui_password;
            return JSON.stringify(obj, null, 2);
        }
    } catch {
        /* 解析失败就原样返回 */
    }
    return text;
}

/** 把当前的访问密码写回 config.json 文本（恢复时不覆盖/不丢失密码） */
function injectPassword(text: string, password: string): string {
    if (!password) return text;
    try {
        const obj = JSON.parse(text) as Record<string, unknown>;
        if (obj && typeof obj === 'object') {
            const global = (
                obj.global && typeof obj.global === 'object' && !Array.isArray(obj.global)
                    ? obj.global
                    : (obj.global = {})
            ) as Record<string, unknown>;
            global.webui_password = password;
            return JSON.stringify(obj, null, 2);
        }
    } catch {
        /* 解析失败就原样返回 */
    }
    return text;
}

/** 收集当前数据生成备份对象 */
export function buildBackup(): BackupBundle {
    const files: Record<string, string> = {};
    for (const info of listDataFiles()) {
        let text = readDataText(info.name);
        if (!text) continue;
        if (info.name === 'config.json') text = stripPassword(text);
        files[info.name] = text;
    }
    const now = Date.now();
    return {
        type: BACKUP_TYPE,
        version: BACKUP_VERSION,
        exportedAt: now,
        exportedAtText: new Date(now).toLocaleString('zh-CN', { hour12: false }),
        files,
    };
}

export interface RestoreResult {
    ok: boolean;
    message?: string;
    restored?: string[];
    /** 恢复前自动快照的绝对路径（失败时为空） */
    snapshot?: string;
}

/** 只允许 data 目录下的 xxx.json，防止路径穿越 */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;

/** 从备份内容恢复；content 为上传的备份 JSON 文本 */
export function restoreBackup(content: string): RestoreResult {
    let bundle: Partial<BackupBundle>;
    try {
        bundle = JSON.parse(content) as Partial<BackupBundle>;
    } catch {
        return { ok: false, message: '备份文件不是合法的 JSON' };
    }
    if (!bundle || bundle.type !== BACKUP_TYPE) {
        return { ok: false, message: '这不是本插件的备份文件' };
    }
    if (bundle.version !== BACKUP_VERSION) {
        return { ok: false, message: `不支持的备份版本：${String(bundle.version)}` };
    }

    const files = bundle.files;
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
        return { ok: false, message: '备份文件缺少 files 内容' };
    }

    /* 先全部校验，任一不合法就整体拒绝，避免恢复一半 */
    const entries: Array<[string, string]> = [];
    for (const [name, text] of Object.entries(files)) {
        if (!SAFE_NAME.test(name)) {
            return { ok: false, message: `备份里包含非法文件名：${name}` };
        }
        if (typeof text !== 'string') {
            return { ok: false, message: `备份文件 ${name} 的内容格式错误` };
        }
        try {
            JSON.parse(text);
        } catch {
            return { ok: false, message: `备份文件 ${name} 不是合法 JSON` };
        }
        entries.push([name, text]);
    }
    if (!entries.length) {
        return { ok: false, message: '备份文件是空的' };
    }

    /* 恢复前自动快照到 data/backups（子目录不参与 /data/files 列表） */
    let snapshot = '';
    try {
        const dir = path.join(getDataDir(), 'backups');
        fs.mkdirSync(dir, { recursive: true });
        snapshot = path.join(dir, `backup-before-restore-${stamp()}.json`);
        fs.writeFileSync(snapshot, JSON.stringify(buildBackup(), null, 2), 'utf-8');
    } catch {
        snapshot = '';
    }

    /* 备份不含密码，恢复时保留当前访问密码，避免被清空或改回旧值 */
    const currentPassword = String(getGlobal().webui_password ?? '');
    const restored: string[] = [];
    for (const [name, text] of entries) {
        writeDataText(name, name === 'config.json' ? injectPassword(text, currentPassword) : text);
        restored.push(name);
    }

    /* 刷新内存：配置 / 群配置重新载入，群管缓存清空；其余模块每次直接读文件 */
    loadStore();
    resetGroupManagersCache();

    return { ok: true, restored, snapshot };
}
