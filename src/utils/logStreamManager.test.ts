import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { toRustLogSource, fromRustLogSource, generateCommand } from './logStreamManager';
import type { LogSourceConfig } from '../types';

describe('generateCommand flood guards', () => {
  it('defaults docker logs to --tail 1000', () => {
    const cmd = generateCommand({
      id: 's',
      paneId: 'p',
      sourceType: 'docker_container',
      displayName: 'd',
      color: null,
      params: { containerNameOrId: 'web' },
      sortOrder: 0,
    });
    expect(cmd).toBe('docker logs -f --tail 1000 web');
  });

  it('defaults kubectl logs to --tail=1000', () => {
    const cmd = generateCommand({
      id: 's',
      paneId: 'p',
      sourceType: 'kubernetes_pod',
      displayName: 'k',
      color: null,
      params: { podName: 'pod-1' },
      sortOrder: 0,
    });
    expect(cmd).toBe('kubectl logs -f pod-1 --tail=1000');
  });
});

describe('generateCommand for local files', () => {
  it('follows a rotated log by name', () => {
    const cmd = generateCommand({
      id: 's',
      paneId: 'p',
      sourceType: 'local_file',
      displayName: 'f',
      color: null,
      params: { filePath: '/var/log/app.log' },
      sortOrder: 0,
    });
    expect(cmd).toBe('tail -F /var/log/app.log');
  });
});

describe('log source wire mapping', () => {
  const source: LogSourceConfig = {
    id: 'src-1',
    paneId: 'pane-1',
    sourceType: 'local_file',
    displayName: 'App Log',
    color: '#00e5c8',
    params: { filePath: '/var/log/app.log' },
    sortOrder: 0,
  };

  it('maps to the Rust snake_case shape with params serialized', () => {
    const rust = toRustLogSource(source);
    expect(rust).toEqual({
      id: 'src-1',
      pane_id: 'pane-1',
      source_type: 'local_file',
      display_name: 'App Log',
      color: '#00e5c8',
      params_json: '{"filePath":"/var/log/app.log"}',
      sort_order: 0,
    });
  });

  it('round-trips back to the frontend shape', () => {
    expect(fromRustLogSource(toRustLogSource(source))).toEqual(source);
  });

  it('tolerates corrupt params_json', () => {
    const rust = { ...toRustLogSource(source), params_json: 'not json' };
    expect(fromRustLogSource(rust).params).toEqual({});
  });
});

describe.skipIf(process.platform === 'win32')('log source values in a shell', () => {
  const HOSTILE = "/tmp/my app/$(echo RAN)`echo RAN`;'x'.log";
  /** Runs the command with every program replaced by one that prints its arguments. */
  const argumentsOf = (sourceType: LogSourceConfig['sourceType'], params: object) => {
    const command = generateCommand({
      id: 's', paneId: 'p', sourceType, displayName: 'd', color: null, params, sortOrder: 0,
    } as LogSourceConfig);
    const [program] = command.split(' ');
    const out = execFileSync('/bin/sh', ['-c', `${program}() { printf '%s\\n' "$@"; }; ${command}`], { encoding: 'utf8' });
    return out.trimEnd().split('\n');
  };

  it('stay single arguments', () => {
    expect(argumentsOf('local_file', { filePath: HOSTILE })).toEqual(['-F', HOSTILE]);
    expect(argumentsOf('docker_container', { containerNameOrId: HOSTILE })).toEqual(['logs', '-f', '--tail', '1000', HOSTILE]);
    expect(argumentsOf('kubernetes_pod', { podName: 'p', namespace: HOSTILE, containerName: HOSTILE }))
      .toEqual(['logs', '-f', 'p', '-n', HOSTILE, '-c', HOSTILE, '--tail=1000']);
    expect(argumentsOf('systemd_journal', { unitName: HOSTILE })).toEqual(['-f', '-u', HOSTILE]);
  });

  it('survive the local and the remote shell of an ssh source', () => {
    const args = argumentsOf('ssh_remote', { host: '-oProxyCommand=x', port: 22, remoteFilePath: HOSTILE });
    expect(args.slice(0, 4)).toEqual(['-p', '22', '--', '-oProxyCommand=x']);
    const remote = execFileSync('/bin/sh', ['-c', `tail() { printf '%s' "$2"; }; ${args[4]}`], { encoding: 'utf8' });
    expect(remote).toBe(HOSTILE);
  });
});
