import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiEndpointError, resolveApiEndpoint } from '../config/endpoint';

// 使用系统临时目录合成环境文件，绝不读取真实 .env；afterEach 兜底清理。
const tempDirs: string[] = [];

function makeRepoRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mytravel-endpoint-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveApiEndpoint', () => {
  it('无文件且进程无值时使用默认端点', () => {
    const endpoint = resolveApiEndpoint({ repoRoot: makeRepoRoot(), processEnv: {} });
    expect(endpoint).toEqual({
      host: '127.0.0.1',
      port: 3000,
      target: 'http://127.0.0.1:3000',
    });
  });

  it('进程端口覆盖文件值（与 process.loadEnvFile 一致）', () => {
    const repoRoot = makeRepoRoot();
    writeFileSync(join(repoRoot, '.env.local'), 'API_HOST=localhost\nAPI_PORT=3000\n');
    const endpoint = resolveApiEndpoint({ repoRoot, processEnv: { API_PORT: '3001' } });
    expect(endpoint.host).toBe('localhost');
    expect(endpoint.port).toBe(3001);
    expect(endpoint.target).toBe('http://localhost:3001');
  });

  it('进程变量为 undefined 时采用文件值', () => {
    const repoRoot = makeRepoRoot();
    writeFileSync(join(repoRoot, '.env.local'), 'API_HOST=localhost\nAPI_PORT=4321\n');
    expect(resolveApiEndpoint({ repoRoot, processEnv: {} })).toEqual({
      host: 'localhost',
      port: 4321,
      target: 'http://localhost:4321',
    });
  });

  it('优先 .env.local，其次 .env', () => {
    const repoRoot = makeRepoRoot();
    writeFileSync(join(repoRoot, '.env'), 'API_PORT=1111\n');
    expect(resolveApiEndpoint({ repoRoot, processEnv: {} }).port).toBe(1111);
    writeFileSync(join(repoRoot, '.env.local'), 'API_PORT=2222\n');
    expect(resolveApiEndpoint({ repoRoot, processEnv: {} }).port).toBe(2222);
  });

  it('支持 export、引号与行尾注释', () => {
    const repoRoot = makeRepoRoot();
    writeFileSync(
      join(repoRoot, '.env.local'),
      ['export API_HOST="localhost"', "API_PORT='4321' # 端口注释", ''].join('\n'),
    );
    const endpoint = resolveApiEndpoint({ repoRoot, processEnv: {} });
    expect(endpoint.host).toBe('localhost');
    expect(endpoint.port).toBe(4321);
  });

  it('IPv6 主机生成带方括号的 target', () => {
    const repoRoot = makeRepoRoot();
    writeFileSync(join(repoRoot, '.env.local'), 'API_HOST=::1\nAPI_PORT=3000\n');
    expect(resolveApiEndpoint({ repoRoot, processEnv: {} }).target).toBe('http://[::1]:3000');
  });

  it('拒绝非 loopback 主机且错误不含原值', () => {
    for (const bad of ['0.0.0.0', '192.168.1.10', 'example.com']) {
      let error: unknown;
      try {
        resolveApiEndpoint({ repoRoot: makeRepoRoot(), processEnv: { API_HOST: bad } });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ApiEndpointError);
      expect((error as Error).message).not.toContain(bad);
    }
  });

  it('拒绝非法端口且错误不含原值', () => {
    for (const bad of ['3001junk', '0', '70000', '1.5', ' 3001', '+3000']) {
      let error: unknown;
      try {
        resolveApiEndpoint({ repoRoot: makeRepoRoot(), processEnv: { API_PORT: bad } });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ApiEndpointError);
      const message = (error as Error).message;
      expect(message).toContain('API_PORT');
      expect(message).not.toContain(bad);
    }
  });

  it('空字符串端口按 API 校验处理为无效', () => {
    expect(() =>
      resolveApiEndpoint({ repoRoot: makeRepoRoot(), processEnv: { API_PORT: '' } }),
    ).toThrow(ApiEndpointError);
  });
});
