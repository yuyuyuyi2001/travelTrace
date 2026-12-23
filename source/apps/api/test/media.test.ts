import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import type { PhotoDto } from '@mytravel/shared';
import { buildServer } from '../src/server.js';
import {
  cleanupTestContexts,
  createImageBuffer,
  createTestContext,
  createVisit,
  ensureRegion,
  readHeaders,
  trackApp,
  waitFor,
  writeHeaders,
  type QaSession,
} from './helpers/travelFixture.js';

afterEach(async () => {
  await cleanupTestContexts();
});

const BOUNDARY = '----mytravelqaboundary';

function multipartBody(filename: string, contentType: string, data: Buffer): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'utf8');
  return Buffer.concat([head, data, tail]);
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

interface UploadOptions {
  readonly filename?: string;
  readonly contentType?: string;
  readonly idempotencyKey?: string;
  readonly visitId?: string;
}

async function upload(
  app: FastifyInstance,
  session: QaSession,
  regionId: string,
  buffer: Buffer,
  options: UploadOptions = {},
): Promise<{ statusCode: number; photo: PhotoDto | null; body: string }> {
  const query = new URLSearchParams({ regionId });
  if (options.visitId) {
    query.set('visitId', options.visitId);
  }
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/photos?${query.toString()}`,
    headers: {
      ...writeHeaders(session),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      'x-idempotency-key': options.idempotencyKey ?? randomUUID(),
    },
    payload: multipartBody(
      options.filename ?? 'qa-photo.jpg',
      options.contentType ?? 'image/jpeg',
      buffer,
    ),
  });
  const parsed = response.json() as { data?: PhotoDto };
  return {
    statusCode: response.statusCode,
    photo: parsed.data ?? null,
    body: response.body,
  };
}

async function getPhoto(app: FastifyInstance, session: QaSession, id: string): Promise<PhotoDto> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/photos/${id}`,
    headers: readHeaders(session),
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { data: PhotoDto }).data;
}

async function waitReady(
  app: FastifyInstance,
  session: QaSession,
  id: string,
): Promise<PhotoDto> {
  return waitFor(
    () => getPhoto(app, session, id),
    (photo) => photo.status === 'ready' || photo.status === 'failed',
  ).then((photo) => {
    if (photo.status !== 'ready') {
      throw new Error(`照片处理失败：${photo.errorCode ?? 'unknown'}`);
    }
    return photo;
  });
}

async function fetchFile(
  app: FastifyInstance,
  session: QaSession,
  id: string,
  variant: string,
): Promise<{ statusCode: number; contentType: string; bytes: Buffer }> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/photos/${id}/file/${variant}`,
    headers: readHeaders(session),
  });
  return {
    statusCode: response.statusCode,
    contentType: String(response.headers['content-type'] ?? ''),
    bytes: response.rawPayload,
  };
}

describe('媒体 API（真实 Sharp 图片 + 私密文件访问）', () => {
  it('JPEG / PNG / WebP 上传并轮询 ready，原图逐字节保留，缩略/展示图为 WebP', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');

    for (const format of ['jpeg', 'png', 'webp'] as const) {
      const buffer = await createImageBuffer(format, 48, 36);
      const result = await upload(context.app, context.session, regionId, buffer, {
        filename: `qa.${format}`,
      });
      expect(result.statusCode).toBe(202);
      const photo = await waitReady(context.app, context.session, result.photo?.id as string);

      expect(photo.sha256).toBe(sha256(buffer));
      expect(photo.bytes).toBe(buffer.length);
      expect(photo.width).toBe(48);
      expect(photo.height).toBe(36);
      expect(photo.hasGps).toBe(false);
      expect(photo.takenLocal).toBeNull();
      expect(photo.takenOffsetMinutes).toBeNull();

      // 原图逐字节相等。
      const original = await fetchFile(context.app, context.session, photo.id, 'original');
      expect(original.statusCode).toBe(200);
      expect(original.bytes.equals(buffer)).toBe(true);

      // 缩略图 / 展示图存在且为 WebP。
      for (const variant of ['thumb', 'display'] as const) {
        const file = await fetchFile(context.app, context.session, photo.id, variant);
        expect(file.statusCode).toBe(200);
        expect(file.contentType).toContain('image/webp');
        expect(file.bytes.length).toBeGreaterThan(0);
        expect(file.bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
        expect(file.bytes.subarray(8, 12).toString('ascii')).toBe('WEBP');
        // 无 GPS / EXIF 元数据块。
        expect(file.bytes.includes(Buffer.from('EXIF'))).toBe(false);
      }
    }
  });

  it('EXIF 方向被纠正（缩略图按方向旋转），且未知时区不伪造 UTC', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');

    const base = await sharp({
      create: { width: 40, height: 30, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer();
    const oriented = await sharp(base).withMetadata({ orientation: 6 }).jpeg().toBuffer();

    const result = await upload(context.app, context.session, regionId, oriented);
    expect(result.statusCode).toBe(202);
    const photo = await waitReady(context.app, context.session, result.photo?.id as string);

    // 方向来自真实 EXIF，原图字节不变。
    expect(photo.orientation).toBe(6);
    // 无 OffsetTimeOriginal：不得伪造 UTC，也不把创建时间当拍摄时间。
    expect(photo.takenLocal).toBeNull();
    expect(photo.takenOffsetMinutes).toBeNull();

    const original = await fetchFile(context.app, context.session, photo.id, 'original');
    expect(original.bytes.equals(oriented)).toBe(true);

    // 缩略图按 EXIF 方向旋转：40x30 -> 30x40。
    const thumb = await fetchFile(context.app, context.session, photo.id, 'thumb');
    const thumbMeta = await sharp(thumb.bytes).metadata();
    expect(thumbMeta.width).toBe(30);
    expect(thumbMeta.height).toBe(40);
  });

  it('拍摄时间与偏移：无拍摄时间不补 UTC，清除时间同时清偏移，孤立偏移被拒', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
    const buffer = await createImageBuffer('jpeg');
    const result = await upload(context.app, context.session, regionId, buffer);
    const photo = await waitReady(context.app, context.session, result.photo?.id as string);

    const setWallClock = await context.app.inject({
      method: 'PATCH',
      url: `/api/v1/photos/${photo.id}`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: photo.revision, takenLocal: '2021-05-04T10:20:30' },
    });
    expect(setWallClock.statusCode).toBe(200);
    const wallClock = (setWallClock.json() as { data: PhotoDto }).data;
    expect(wallClock.takenLocal).toBe('2021-05-04T10:20:30');
    expect(wallClock.takenOffsetMinutes).toBeNull();

    const withOffset = await context.app.inject({
      method: 'PATCH',
      url: `/api/v1/photos/${photo.id}`,
      headers: writeHeaders(context.session),
      payload: {
        expectedRevision: wallClock.revision,
        takenLocal: '2021-05-04T10:20:30',
        takenOffsetMinutes: 480,
      },
    });
    expect(withOffset.statusCode).toBe(200);
    expect((withOffset.json() as { data: PhotoDto }).data.takenOffsetMinutes).toBe(480);

    // 清除拍摄时间时偏移同步清空。
    const cleared = await context.app.inject({
      method: 'PATCH',
      url: `/api/v1/photos/${photo.id}`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: (withOffset.json() as { data: PhotoDto }).data.revision, takenLocal: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect((cleared.json() as { data: PhotoDto }).data.takenOffsetMinutes).toBeNull();

    // 只有偏移、没有拍摄时间：拒绝。
    const orphanOffset = await context.app.inject({
      method: 'PATCH',
      url: `/api/v1/photos/${photo.id}`,
      headers: writeHeaders(context.session),
      payload: {
        expectedRevision: (cleared.json() as { data: PhotoDto }).data.revision,
        takenLocal: null,
        takenOffsetMinutes: 480,
      },
    });
    expect(orphanOffset.statusCode).toBe(400);
  });

  it('匿名 401，未知照片 / 错误 variant / 危险路径均 404', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
    const buffer = await createImageBuffer('png');
    const result = await upload(context.app, context.session, regionId, buffer, { filename: 'qa.png' });
    const photo = await waitReady(context.app, context.session, result.photo?.id as string);

    const anonymous = await context.app.inject({
      method: 'GET',
      url: `/api/v1/photos/${photo.id}/file/original`,
    });
    expect(anonymous.statusCode).toBe(401);

    const unknown = await fetchFile(context.app, context.session, randomUUID(), 'original');
    expect(unknown.statusCode).toBe(404);

    const badVariant = await fetchFile(context.app, context.session, photo.id, 'huge');
    expect(badVariant.statusCode).toBe(404);

    const traversal = await context.app.inject({
      method: 'GET',
      url: `/api/v1/photos/${photo.id}/file/..%2f..%2fsecret`,
      headers: readHeaders(context.session),
    });
    expect(traversal.statusCode).toBe(404);
  });

  it('拒绝非照片内容、超出大小与像素上限', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');

    const notImage = await upload(context.app, context.session, regionId, Buffer.from('not an image at all'));
    expect(notImage.statusCode).toBe(415);

    const tiny = await createTestContext({ PHOTO_MAX_BYTES: '10' });
    const tinyRegion = await ensureRegion(tiny.app, tiny.session, '330200', '宁波');
    const oversize = await upload(tiny.app, tiny.session, tinyRegion, await createImageBuffer('jpeg'));
    expect(oversize.statusCode).toBe(413);

    const smallPixels = await createTestContext({ PHOTO_MAX_PIXELS: '500' });
    const pixelRegion = await ensureRegion(smallPixels.app, smallPixels.session, '330300', '温州');
    const tooManyPixels = await upload(
      smallPixels.app,
      smallPixels.session,
      pixelRegion,
      await createImageBuffer('jpeg', 40, 30),
    );
    expect([413, 415]).toContain(tooManyPixels.statusCode);
  });

  it('幂等：同 key 同内容重试返回同一照片，不同内容冲突 409', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
    const key = randomUUID();
    const buffer = await createImageBuffer('jpeg');

    const first = await upload(context.app, context.session, regionId, buffer, { idempotencyKey: key });
    expect(first.statusCode).toBe(202);
    await waitReady(context.app, context.session, first.photo?.id as string);

    const retry = await upload(context.app, context.session, regionId, buffer, { idempotencyKey: key });
    expect(retry.statusCode).toBe(202);
    expect(retry.photo?.id).toBe(first.photo?.id);

    const count = context.handle.sqlite
      .prepare('SELECT COUNT(*) AS c FROM photos')
      .get() as { c: number };
    expect(count.c).toBe(1);

    const different = await createImageBuffer('png');
    const conflict = await upload(context.app, context.session, regionId, different, {
      idempotencyKey: key,
      filename: 'other.png',
    });
    expect(conflict.statusCode).toBe(409);
  });

  it('排序必须完整且同范围；封面归属错误被拒，删除封面自动回退', async () => {
    const context = await createTestContext();
    const regionA = await ensureRegion(context.app, context.session, '330100', '杭州');
    const regionB = await ensureRegion(context.app, context.session, '330200', '宁波');

    const a = await upload(context.app, context.session, regionA, await createImageBuffer('jpeg'), {
      filename: 'a.jpg',
    });
    const b = await upload(context.app, context.session, regionA, await createImageBuffer('jpeg'), {
      filename: 'b.jpg',
    });
    const other = await upload(context.app, context.session, regionB, await createImageBuffer('jpeg'), {
      filename: 'c.jpg',
    });
    const aReady = await waitReady(context.app, context.session, a.photo?.id as string);
    const bReady = await waitReady(context.app, context.session, b.photo?.id as string);
    const otherReady = await waitReady(context.app, context.session, other.photo?.id as string);

    // 完整排序成功。
    const reorder = await context.app.inject({
      method: 'POST',
      url: '/api/v1/photos/reorder',
      headers: writeHeaders(context.session),
      payload: { scope: 'city', scopeId: regionA, ids: [bReady.id, aReady.id] },
    });
    expect(reorder.statusCode).toBe(200);

    // 缺少一张被拒。
    const missing = await context.app.inject({
      method: 'POST',
      url: '/api/v1/photos/reorder',
      headers: writeHeaders(context.session),
      payload: { scope: 'city', scopeId: regionA, ids: [aReady.id] },
    });
    expect(missing.statusCode).toBe(400);

    // 含其它范围照片被拒。
    const foreign = await context.app.inject({
      method: 'POST',
      url: '/api/v1/photos/reorder',
      headers: writeHeaders(context.session),
      payload: { scope: 'city', scopeId: regionA, ids: [aReady.id, otherReady.id] },
    });
    expect(foreign.statusCode).toBe(400);

    // 封面必须是同城照片。
    const cityDetail = await context.app.inject({
      method: 'GET',
      url: `/api/v1/cities/${regionA}`,
      headers: readHeaders(context.session),
    });
    const footprintRevision = (
      cityDetail.json() as { data: { footprint: { revision: number } } }
    ).data.footprint.revision;

    const wrongCover = await context.app.inject({
      method: 'POST',
      url: `/api/v1/cities/${regionA}/cover`,
      headers: writeHeaders(context.session),
      payload: { photoId: otherReady.id, expectedRevision: footprintRevision },
    });
    expect(wrongCover.statusCode).toBe(400);

    const okCover = await context.app.inject({
      method: 'POST',
      url: `/api/v1/cities/${regionA}/cover`,
      headers: writeHeaders(context.session),
      payload: { photoId: aReady.id, expectedRevision: footprintRevision },
    });
    expect(okCover.statusCode).toBe(200);

    // 删除封面照片后自动改选下一张 ready 照片。
    const deleted = await context.app.inject({
      method: 'DELETE',
      url: `/api/v1/photos/${aReady.id}`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: aReady.revision },
    });
    expect(deleted.statusCode).toBe(200);

    const after = await context.app.inject({
      method: 'GET',
      url: `/api/v1/cities/${regionA}`,
      headers: readHeaders(context.session),
    });
    const coverAfter = (after.json() as { data: { footprint: { coverPhotoId: string | null } } }).data
      .footprint.coverPhotoId;
    expect(coverAfter).toBe(bReady.id);
  });

  it('照片 keep/trash、旅行移动与恢复不误恢复此前单删照片', async () => {
    const context = await createTestContext();
    const regionA = await ensureRegion(context.app, context.session, '330100', '杭州');
    const regionB = await ensureRegion(context.app, context.session, '330200', '宁波');
    const visit = await createVisit(context.app, context.session, regionA);

    const keepPhoto = await upload(context.app, context.session, regionA, await createImageBuffer('jpeg'), {
      visitId: visit.id,
    });
    const keepReady = await waitReady(context.app, context.session, keepPhoto.photo?.id as string);

    // 单删一张照片（此前单删）。
    const single = await upload(context.app, context.session, regionA, await createImageBuffer('jpeg'), {
      visitId: visit.id,
    });
    const singleReady = await waitReady(context.app, context.session, single.photo?.id as string);
    const singleDeleted = await context.app.inject({
      method: 'DELETE',
      url: `/api/v1/photos/${singleReady.id}`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: singleReady.revision },
    });
    expect(singleDeleted.statusCode).toBe(200);

    // 删除旅行并回收照片。
    const deleteVisit = await context.app.inject({
      method: 'DELETE',
      url: `/api/v1/visits/${visit.id}`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: visit.revision, photos: 'trash' },
    });
    expect(deleteVisit.statusCode).toBe(200);
    const trashedKeep = await getPhoto(context.app, context.session, keepReady.id);
    expect(trashedKeep.deletedAt).not.toBeNull();
    expect(trashedKeep.trashedByVisitId).toBe(visit.id);

    // 恢复旅行：只恢复本次连带回收的照片，不恢复此前单删。
    const restoreVisit = await context.app.inject({
      method: 'POST',
      url: `/api/v1/visits/${visit.id}/restore`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: (deleteVisit.json() as { data: { revision: number } }).data.revision },
    });
    expect(restoreVisit.statusCode).toBe(200);
    expect((await getPhoto(context.app, context.session, keepReady.id)).deletedAt).toBeNull();
    expect((await getPhoto(context.app, context.session, singleReady.id)).deletedAt).not.toBeNull();

    // keep：删除旅行后照片保留在城市相册（visitId 置空）。
    const keepVisit = await createVisit(context.app, context.session, regionA);
    const keptPhoto = await upload(context.app, context.session, regionA, await createImageBuffer('jpeg'), {
      visitId: keepVisit.id,
    });
    const keptReady = await waitReady(context.app, context.session, keptPhoto.photo?.id as string);
    await context.app.inject({
      method: 'DELETE',
      url: `/api/v1/visits/${keepVisit.id}`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: keepVisit.revision, photos: 'keep' },
    });
    const keptAfter = await getPhoto(context.app, context.session, keptReady.id);
    expect(keptAfter.deletedAt).toBeNull();
    expect(keptAfter.visitId).toBeNull();

    // 旅行移动城市时照片随行。
    const moveVisit = await createVisit(context.app, context.session, regionA);
    const movedPhoto = await upload(context.app, context.session, regionA, await createImageBuffer('jpeg'), {
      visitId: moveVisit.id,
    });
    const movedReady = await waitReady(context.app, context.session, movedPhoto.photo?.id as string);
    const moved = await context.app.inject({
      method: 'PATCH',
      url: `/api/v1/visits/${moveVisit.id}`,
      headers: writeHeaders(context.session),
      payload: {
        regionId: regionB,
        title: '迁移后的旅行',
        startDate: { precision: 'unknown' },
        endDate: { precision: 'unknown' },
        visitStatus: 'visited',
        travelType: 'leisure',
        body: { type: 'doc', content: [] },
        lifecycle: 'published',
        expectedRevision: moveVisit.revision,
      },
    });
    expect(moved.statusCode).toBe(200);
    expect((await getPhoto(context.app, context.session, movedReady.id)).regionId).toBe(regionB);

    const inRegionB = await context.app.inject({
      method: 'GET',
      url: `/api/v1/photos?regionId=${regionB}`,
      headers: readHeaders(context.session),
    });
    const ids = (inRegionB.json() as { data: PhotoDto[] }).data.map((photo) => photo.id);
    expect(ids).toContain(movedReady.id);
  });

  it('失败任务可复现并可重试；启动时 running/queued 任务被恢复处理', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
    const userId = context.session.userId;

    // 真实失败路径：原图缺失 -> worker 处理失败。
    const missingId = randomUUID();
    const now = Date.now();
    context.handle.sqlite
      .prepare(
        `INSERT INTO photos (id, user_id, region_id, original_filename, content_type, bytes, sha256, status,
           relative_original, idempotency_key, revision, created_at, updated_at)
         VALUES (?, ?, ?, 'missing.jpg', 'image/jpeg', 10, ?, 'processing', ?, ?, 1, ?, ?)`,
      )
      .run(missingId, userId, regionId, 'a'.repeat(64), `originals/${missingId}.jpg`, randomUUID(), now, now);
    context.handle.sqlite
      .prepare(
        `INSERT INTO media_jobs (id, user_id, photo_id, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, 'queued', 0, ?, ?)`,
      )
      .run(randomUUID(), userId, missingId, now, now);

    const failed = await waitFor(
      () =>
        context.handle.sqlite
          .prepare('SELECT status, error_code FROM photos WHERE id = ?')
          .get(missingId) as { status: string; error_code: string | null },
      (row) => row.status === 'failed',
      8000,
      100,
    );
    expect(failed.status).toBe('failed');

    // 重试：真实置为 processing 并重新排队，再次因原图缺失失败。
    const retry = await context.app.inject({
      method: 'POST',
      url: `/api/v1/photos/${missingId}/retry`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: 1 },
    });
    expect(retry.statusCode).toBe(200);
    const afterRetry = await waitFor(
      () =>
        context.handle.sqlite
          .prepare('SELECT status, revision FROM photos WHERE id = ?')
          .get(missingId) as { status: string; revision: number },
      (row) => row.status === 'failed' && row.revision >= 2,
      8000,
      100,
    );
    expect(afterRetry.status).toBe('failed');

    // 启动恢复：关闭当前 worker，写入 running 任务与 staging 文件，重启后应恢复并处理成功。
    await context.app.close();
    const recoverId = randomUUID();
    const jpeg = await createImageBuffer('jpeg', 50, 40);
    const stagingRel = `staging/${recoverId}.jpg`;
    const stagingAbs = join(context.mediaDir, stagingRel);
    mkdirSync(join(context.mediaDir, 'staging'), { recursive: true });
    writeFileSync(stagingAbs, jpeg);
    const ts = Date.now();
    context.handle.sqlite
      .prepare(
        `INSERT INTO photos (id, user_id, region_id, original_filename, content_type, bytes, sha256, status,
           relative_original, staging_path, idempotency_key, revision, created_at, updated_at)
         VALUES (?, ?, ?, 'recover.jpg', 'image/jpeg', ?, ?, 'processing', ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        recoverId,
        userId,
        regionId,
        jpeg.length,
        sha256(jpeg),
        `originals/${recoverId}.jpg`,
        stagingRel,
        randomUUID(),
        ts,
        ts,
      );
    context.handle.sqlite
      .prepare(
        `INSERT INTO media_jobs (id, user_id, photo_id, status, attempts, staging_path, created_at, updated_at)
         VALUES (?, ?, ?, 'running', 0, ?, ?, ?)`,
      )
      .run(randomUUID(), userId, recoverId, stagingRel, ts, ts);

    const app2 = buildServer({ config: context.config, database: context.handle, logger: false });
    trackApp(app2);
    await app2.ready();

    const recovered = await waitFor(
      () =>
        context.handle.sqlite
          .prepare('SELECT status, relative_thumb FROM photos WHERE id = ?')
          .get(recoverId) as { status: string; relative_thumb: string | null },
      (row) => row.status === 'ready',
      8000,
      100,
    );
    expect(recovered.status).toBe('ready');
    expect(recovered.relative_thumb).toBeTruthy();
    expect(existsSync(join(context.mediaDir, `originals/${recoverId}.jpg`))).toBe(true);
    expect(readFileSync(join(context.mediaDir, `originals/${recoverId}.jpg`)).equals(jpeg)).toBe(true);
  });
});
