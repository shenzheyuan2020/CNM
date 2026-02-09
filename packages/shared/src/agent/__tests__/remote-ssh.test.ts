import { describe, it, expect } from 'bun:test'
import { join, resolve } from 'path'
import { getRemoteSshCacheRoot, resolveRemoteAndLocalPath, type ActiveRemoteSshConfig } from '../remote-ssh'

describe('resolveRemoteAndLocalPath', () => {
  const workspaceRootPath = join(process.cwd(), '__test_workspace__')
  const remote: ActiveRemoteSshConfig = {
    enabled: true,
    host: 'user@example.com',
    rootPath: '/home/user/repo',
  }
  const cacheRoot = getRemoteSshCacheRoot(workspaceRootPath, remote)

  it('maps project-relative paths under rootPath', () => {
    const mapping = resolveRemoteAndLocalPath(workspaceRootPath, remote, 'src/index.ts')
    expect(mapping).not.toBeNull()
    expect(mapping?.remotePath).toBe('/home/user/repo/src/index.ts')
    expect(mapping?.localPath).toBe(resolve(cacheRoot, 'src', 'index.ts'))
  })

  it('normalizes .. traversal and maps outside-root paths under __abs__', () => {
    const mapping = resolveRemoteAndLocalPath(workspaceRootPath, remote, '../secret.txt')
    expect(mapping).not.toBeNull()
    expect(mapping?.remotePath).toBe('/home/user/secret.txt')
    expect(mapping?.localPath).toBe(resolve(cacheRoot, '__abs__', 'home', 'user', 'secret.txt'))
  })

  it('normalizes absolute remote paths containing .. segments', () => {
    const mapping = resolveRemoteAndLocalPath(workspaceRootPath, remote, '/home/user/repo/../.ssh/id_rsa')
    expect(mapping).not.toBeNull()
    expect(mapping?.remotePath).toBe('/home/user/.ssh/id_rsa')
    expect(mapping?.localPath).toBe(resolve(cacheRoot, '__abs__', 'home', 'user', '.ssh', 'id_rsa'))
  })

  it('derives remote paths from cached local paths', () => {
    const localPath = resolve(cacheRoot, 'src', 'index.ts')
    const mapping = resolveRemoteAndLocalPath(workspaceRootPath, remote, localPath)
    expect(mapping).not.toBeNull()
    expect(mapping?.remotePath).toBe('/home/user/repo/src/index.ts')
    expect(mapping?.localPath).toBe(localPath)
  })

  it('derives absolute remote paths from __abs__ cached paths', () => {
    const localPath = resolve(cacheRoot, '__abs__', 'etc', 'hosts')
    const mapping = resolveRemoteAndLocalPath(workspaceRootPath, remote, localPath)
    expect(mapping).not.toBeNull()
    expect(mapping?.remotePath).toBe('/etc/hosts')
    expect(mapping?.localPath).toBe(localPath)
  })
})

