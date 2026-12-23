import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { crc32 } from 'node:zlib';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { BackupDto } from '@mytravel/shared';
import {
  applyPendingRestore,
  inspectArchive,
  restoreArchive,
  RESTORE_LIMITS,
  type InspectLimits,
} from '../src/services/backupService.js';
import {
  cleanupTestContexts,
  createImageBuffer,
  createTestContext,
  createVisit,
  ensureRegion,
  readHeaders,
  waitFor,
  writeHeaders,
  type QaSession,
  type TestContext,
} from './helpers/travelFixture.js';

afterEach(async () => {
  await cleanupTestContexts();
});

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function inspectLimits(): InspectLimits {
  return {
    compressedMaxBytes: RESTORE_LIMITS.compressedMaxBytes,
    unpackedMaxBytes: RESTORE_LIMITS.unpackedMaxBytes,
    genericEntryMaxBytes: RESTORE_LIMITS.genericEntryMaxBytes,
    originalMaxBytes: 30 * 1024 * 1024 + 1024 * 1024,
    maxEntries: RESTORE_LIMITS.maxEntries,
    maxRatio: RESTORE_LIMITS.maxRatio,
  };
}

/* ------------------------------------------------------------------ *
 * 最小 STORE ZIP 写入器：完全控制条目名与外部属性，用于构造恶意包。
 * ------------------------------------------------------------------ */

interface ZipEntryInput {
  readonly name: string;
  readonly data: Buffer;
  /** 外部属性（高 16 位为 Unix mode）；符号链接用 0o120777 << 16。 */
  readonly externalAttrs?: number;
}

function buildStoredZip(entries: readonly ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const checksum = crc32(data);
    const external = entry.externalAttrs ?? 0;

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum >>> 0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    localParts.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum >>> 0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(external >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralParts.push(central);

    offset += local.length + data.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuffer, end]);
}

/** 递归收集目录内容为 STORE 条目（正斜杠路径）。 */
function collectDirectory(dir: string, prefix = ''): ZipEntryInput[] {
  const entries: ZipEntryInput[] = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const absolute = join(dir, item.name);
    const name = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) {
      entries.push(...collectDirectory(absolute, name));
    } else {
      entries.push({ name, data: readFileSync(absolute) });
    }
  }
  return entries;
}

/** 把目录内容复制到目标目录（保留相对路径）。 */
function copyTree(srcDir: string, destDir: string): void {
  for (const entry of collectDirectory(srcDir)) {
    const target = join(destDir, ...entry.name.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.data);
  }
}

/* ------------------------------------------------------------------ *
 * 备份流程辅助
 * ------------------------------------------------------------------ */

async function createBackup(
  app: FastifyInstance,
  session: QaSession,
): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/backups',
    headers: writeHeaders(session),
    payload: {},
  });
  expect(response.statusCode).toBe(202);
  return (response.json() as { data: { id: string } }).data.id;
}

async function waitBackupReady(
  app: FastifyInstance,
  session: QaSession,
  id: string,
): Promise<BackupDto> {
  return waitFor(
    async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/v1/backups/${id}`,
        headers: readHeaders(session),
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { data: BackupDto }).data;
    },
    (record) => record.status === 'ready' || record.status === 'failed',
    15000,
    100,
  ).then((record) => {
    if (record.status !== 'ready') {
      throw new Error(`备份失败：${record.errorCode ?? 'unknown'}`);
    }
    return record;
  });
}

async function downloadBackup(
  app: FastifyInstance,
  session: QaSession,
  id: string,
): Promise<Buffer> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/backups/${id}/download`,
    headers: readHeaders(session),
  });
  expect(response.statusCode).toBe(200);
  expect(String(response.headers['content-type'])).toContain('application/zip');
  return response.rawPayload;
}

function tempWork(context: TestContext, label: string): string {
  const dir = join(context.root, `work-${label}-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

interface SeedResult {
  readonly regionId: string;
  readonly visitId: string;
  readonly originalHashes: string[];
}

/** 造真实数据：一次 published 旅行 + 两张原图（其中一张进回收站）。 */
async function seed(context: TestContext): Promise<SeedResult> {
  const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
  const visit = await createVisit(context.app, context.session, regionId);
  const hashes: string[] = [];
  for (let index = 0; index < 2; index += 1) {
    const buffer = await createImageBuffer('jpeg', 40 + index, 30 + index);
    hashes.push(createHash('sha256').update(buffer).digest('hex'));
    const boundary = `----qa${randomUUID()}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="qa-${index}.jpg"\r\n` +
        `Content-Type: image/jpeg\r\n\r\n`,
      'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const uploadResponse = await context.app.inject({
      method: 'POST',
      url: `/api/v1/photos?regionId=${regionId}`,
      headers: {
        ...writeHeaders(context.session),
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'x-idempotency-key': randomUUID(),
      },
      payload: Buffer.concat([head, buffer, tail]),
    });
    expect(uploadResponse.statusCode).toBe(202);
    const photoId = (uploadResponse.json() as { data: { id: string } }).data.id;
    const ready = await waitFor(
      async () => {
        const response = await context.app.inject({
          method: 'GET',
          url: `/api/v1/photos/${photoId}`,
          headers: readHeaders(context.session),
        });
        return (response.json() as { data: { status: string; revision: number } }).data;
      },
      (photo) => photo.status === 'ready' || photo.status === 'failed',
    );
    expect(ready.status).toBe('ready');
    if (index === 1) {
      // 第二张软删除进回收站，备份仍应包含其原图。
      const deleted = await context.app.inject({
        method: 'DELETE',
        url: `/api/v1/photos/${photoId}`,
        headers: writeHeaders(context.session),
        payload: { expectedRevision: ready.revision },
      });
      expect(deleted.statusCode).toBe(200);
    }
  }
  return { regionId, visitId: visit.id, originalHashes: hashes };
}

describe('备份与恢复（真实数据 + 真实 ZIP）', () => {
  it('创建 ZIP 到 ready，下载需登录，解包校验 manifest/checksum/一致 DB/sessions 空', async () => {
    const context = await createTestContext();
    const seedResult = await seed(context);

    const backupId = await createBackup(context.app, context.session);
    const record = await waitBackupReady(context.app, context.session, backupId);
    expect(record.recordCounts?.photos).toBe(2);
    expect(record.recordCounts?.visits).toBe(1);

    // 下载需登录。
    const anonymous = await context.app.inject({
      method: 'GET',
      url: `/api/v1/backups/${backupId}/download`,
    });
    expect(anonymous.statusCode).toBe(401);

    const zip = await downloadBackup(context.app, context.session, backupId);
    expect(zip.length).toBeGreaterThan(0);

    const archivePath = join(tempWork(context, 'dl'), 'backup.zip');
    writeFileSync(archivePath, zip);
    const workDir = tempWork(context, 'inspect');
    const result = await inspectArchive({
      archivePath,
      workDir,
      compressedBytes: zip.length,
      limits: inspectLimits(),
    });

    expect(result.counts.photos).toBe(2);
    const paths = result.manifest.files.map((file) => file.path);
    expect(paths).toContain('records.json');
    expect(paths).toContain('database.sqlite');
    expect(paths).toContain('district-catalog.json');
    expect(paths.filter((path) => path.startsWith('files/originals/'))).toHaveLength(2);

    // 快照 DB 的 sessions 必须为空。
    const snapshot = new Database(join(result.extractedDir, 'database.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const sessions = snapshot.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number };
      expect(sessions.c).toBe(0);
      const photos = snapshot.prepare('SELECT relative_original, sha256 FROM photos').all() as Array<{
        relative_original: string;
        sha256: string;
      }>;
      expect(photos).toHaveLength(2);
      for (const photo of photos) {
        expect(seedResult.originalHashes).toContain(photo.sha256);
        expect(sha256File(join(result.extractedDir, 'files', photo.relative_original))).toBe(photo.sha256);
      }
    } finally {
      snapshot.close();
    }
  });

  it('对临时空目录真实恢复，记录数与每张原图 hash 相同', async () => {
    const context = await createTestContext();
    const seedResult = await seed(context);
    const backupId = await createBackup(context.app, context.session);
    await waitBackupReady(context.app, context.session, backupId);
    const zip = await downloadBackup(context.app, context.session, backupId);
    const archivePath = join(tempWork(context, 'restore-src'), 'backup.zip');
    writeFileSync(archivePath, zip);

    const targetData = join(tempWork(context, 'restore-data'), 'data');
    const targetMedia = join(tempWork(context, 'restore-media'), 'media');
    const summary = await restoreArchive({
      archivePath,
      dataDir: targetData,
      mediaDir: targetMedia,
      apply: true,
    });
    expect(summary.applied).toBe(true);
    expect(summary.counts.photos).toBe(2);

    const restored = new Database(join(targetData, 'travel.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const photos = restored
        .prepare('SELECT relative_original, sha256, bytes FROM photos')
        .all() as Array<{ relative_original: string; sha256: string; bytes: number }>;
      expect(photos).toHaveLength(2);
      for (const photo of photos) {
        const file = join(targetMedia, photo.relative_original);
        expect(existsSync(file)).toBe(true);
        expect(statSync(file).size).toBe(photo.bytes);
        expect(sha256File(file)).toBe(photo.sha256);
        expect(seedResult.originalHashes).toContain(photo.sha256);
      }
      const visits = restored.prepare('SELECT COUNT(*) AS c FROM visits').get() as { c: number };
      expect(visits.c).toBe(1);
    } finally {
      restored.close();
    }
  });

  it('篡改 hash / 路径穿越 / 符号链接 / 未知版本预检拒绝且源数据不变', async () => {
    const context = await createTestContext();
    await seed(context);
    const backupId = await createBackup(context.app, context.session);
    await waitBackupReady(context.app, context.session, backupId);
    const zip = await downloadBackup(context.app, context.session, backupId);
    const archivePath = join(tempWork(context, 'tamper-src'), 'backup.zip');
    writeFileSync(archivePath, zip);

    // 先解包拿到真实内容，再构造被篡改的包。
    const workDir = tempWork(context, 'tamper');
    const extracted = await inspectArchive({
      archivePath,
      workDir,
      compressedBytes: zip.length,
      limits: inspectLimits(),
    });

    const photoRow = context.handle.sqlite
      .prepare('SELECT relative_original, sha256 FROM photos LIMIT 1')
      .get() as { relative_original: string; sha256: string };
    const sourceOriginal = join(context.mediaDir, photoRow.relative_original);
    const sourceHashBefore = sha256File(sourceOriginal);
    const photosBefore = (
      context.handle.sqlite.prepare('SELECT COUNT(*) AS c FROM photos').get() as { c: number }
    ).c;

    // 1) 篡改原图字节（manifest hash 不变）。
    const tamperedDir = tempWork(context, 'tampered');
    copyTree(extracted.extractedDir, tamperedDir);
    const tamperedOriginal = join(tamperedDir, 'files', photoRow.relative_original);
    writeFileSync(tamperedOriginal, Buffer.concat([readFileSync(tamperedOriginal), Buffer.from('x')]));
    const tamperedZip = join(tempWork(context, 'tampered-zip'), 'backup.zip');
    writeFileSync(tamperedZip, buildStoredZip(collectDirectory(tamperedDir)));
    await expect(
      inspectArchive({
        archivePath: tamperedZip,
        workDir: tempWork(context, 'tampered-out'),
        compressedBytes: statSync(tamperedZip).size,
        limits: inspectLimits(),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' });

    // 2) 未知格式版本。
    const versionDir = tempWork(context, 'version');
    copyTree(extracted.extractedDir, versionDir);
    const manifestPath = join(versionDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { formatVersion: number };
    manifest.formatVersion = 999;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const versionZip = join(tempWork(context, 'version-zip'), 'backup.zip');
    writeFileSync(versionZip, buildStoredZip(collectDirectory(versionDir)));
    await expect(
      inspectArchive({
        archivePath: versionZip,
        workDir: tempWork(context, 'version-out'),
        compressedBytes: statSync(versionZip).size,
        limits: inspectLimits(),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' });

    // 3) 路径穿越。
    const traversalZip = join(tempWork(context, 'traversal'), 'backup.zip');
    writeFileSync(
      traversalZip,
      buildStoredZip([{ name: '../evil.txt', data: Buffer.from('evil') }]),
    );
    await expect(
      inspectArchive({
        archivePath: traversalZip,
        workDir: tempWork(context, 'traversal-out'),
        compressedBytes: statSync(traversalZip).size,
        limits: inspectLimits(),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' });

    // 4) 符号链接条目。
    const symlinkZip = join(tempWork(context, 'symlink'), 'backup.zip');
    writeFileSync(
      symlinkZip,
      buildStoredZip([
        { name: 'files/originals/link.jpg', data: Buffer.from('/etc/passwd'), externalAttrs: 0o120777 << 16 },
      ]),
    );
    await expect(
      inspectArchive({
        archivePath: symlinkZip,
        workDir: tempWork(context, 'symlink-out'),
        compressedBytes: statSync(symlinkZip).size,
        limits: inspectLimits(),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' });

    // 源数据不变。
    expect(sha256File(sourceOriginal)).toBe(sourceHashBefore);
    expect(
      (context.handle.sqlite.prepare('SELECT COUNT(*) AS c FROM photos').get() as { c: number }).c,
    ).toBe(photosBefore);
  });

  it('接近 100000 字符的可压缩正文不会被自有 ZIP 的 maxRatio 预检拒绝', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
    // 高度可压缩的长正文（ASCII，控制在 200 KiB body 限制内）：
    // 若打包使用 DEFLATE，压缩比可能远超 200；STORE 打包则约等于 1。
    const longText = 'a'.repeat(99000);
    await createVisit(context.app, context.session, regionId, {
      title: '超长正文',
      body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: longText }] }] },
    });

    const backupId = await createBackup(context.app, context.session);
    await waitBackupReady(context.app, context.session, backupId);
    const zip = await downloadBackup(context.app, context.session, backupId);
    const archivePath = join(tempWork(context, 'ratio'), 'backup.zip');
    writeFileSync(archivePath, zip);

    // 项目自己导出的 ZIP 必须能通过自己的预检（STORE 不压缩，压缩比约 1）。
    const result = await inspectArchive({
      archivePath,
      workDir: tempWork(context, 'ratio-out'),
      compressedBytes: zip.length,
      limits: inspectLimits(),
    });
    expect(result.counts.visits).toBe(1);
  });

  it('apply 缺口令/缺令牌/过期拒绝；合法仅写 marker 并由 applyPendingRestore 生效，回退 DB 保留', async () => {
    const context = await createTestContext();
    await seed(context);
    const backupId = await createBackup(context.app, context.session);
    await waitBackupReady(context.app, context.session, backupId);

    const preflightResponse = await context.app.inject({
      method: 'POST',
      url: '/api/v1/restore/preflight-local',
      headers: writeHeaders(context.session),
      payload: { backupId },
    });
    expect(preflightResponse.statusCode).toBe(200);
    const preflight = (
      preflightResponse.json() as { data: { id: string; token: string; expiresAt: number } }
    ).data;

    const apply = (body: Record<string, unknown>) =>
      context.app.inject({
        method: 'POST',
        url: '/api/v1/restore/apply',
        headers: writeHeaders(context.session),
        payload: body,
      });

    const missingPhrase = await apply({ preflightId: preflight.id, token: preflight.token, confirmation: 'nope' });
    expect(missingPhrase.statusCode).toBe(400);

    const missingToken = await apply({
      preflightId: preflight.id,
      confirmation: '恢复并替换当前数据',
    });
    expect(missingToken.statusCode).toBe(400);

    // 过期：直接改写预检记录的有效期。
    const recordPath = join(context.backupDir, 'preflight', `${preflight.id}.json`);
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { expiresAt: number };
    record.expiresAt = Date.now() - 1000;
    writeFileSync(recordPath, JSON.stringify(record));
    const expired = await apply({
      preflightId: preflight.id,
      token: preflight.token,
      confirmation: '恢复并替换当前数据',
    });
    expect(expired.statusCode).toBe(400);

    // 合法应用：只准备候选并写 marker，不在此刻替换运行中的 DB。
    const freshPreflight = await context.app.inject({
      method: 'POST',
      url: '/api/v1/restore/preflight-local',
      headers: writeHeaders(context.session),
      payload: { backupId },
    });
    const fresh = (freshPreflight.json() as { data: { id: string; token: string } }).data;
    const applied = await apply({
      preflightId: fresh.id,
      token: fresh.token,
      confirmation: '恢复并替换当前数据',
    });
    expect(applied.statusCode).toBe(202);
    expect((applied.json() as { data: { status: string } }).data.status).toBe('restart-required');
    expect(existsSync(join(context.dataDir, 'restore-pending.json'))).toBe(true);

    // 关闭应用与句柄后，启动前应用恢复。
    await context.app.close();
    context.handle.close();
    const pendingResult = await applyPendingRestore(context.config);
    expect(pendingResult.applied).toBe(true);

    const fallbackDir = join(context.dataDir, 'restore-fallback');
    expect(existsSync(fallbackDir)).toBe(true);
    expect(readdirSync(fallbackDir).some((name) => name.endsWith('.sqlite'))).toBe(true);

    const reopened = new Database(join(context.dataDir, 'travel.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const photos = reopened.prepare('SELECT COUNT(*) AS c FROM photos').get() as { c: number };
      expect(photos.c).toBe(2);
      const sessions = reopened.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number };
      expect(sessions.c).toBe(0);
    } finally {
      reopened.close();
    }
    rmSync(join(context.dataDir, 'restore-result.json'), { force: true });
  });
});
