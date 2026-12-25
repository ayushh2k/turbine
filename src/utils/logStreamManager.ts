import type {
  LogSourceConfig,
  LogSourceType,
  LogSourceParams,
  LocalFileParams,
  DockerContainerParams,
  SshRemoteParams,
  KubernetesPodParams,
  SystemdJournalParams,
  CustomCommandParams,
} from '../types';
import { shellQuote, shellQuotePath } from './shellQuote';

/** Wire shape of a log source as the Rust backend stores it (snake_case, params as JSON string). */
export interface RustLogSourceConfig {
  id: string;
  pane_id: string;
  source_type: string;
  display_name: string;
  color: string | null;
  params_json: string;
  sort_order: number;
}

export function toRustLogSource(source: LogSourceConfig): RustLogSourceConfig {
  return {
    id: source.id,
    pane_id: source.paneId,
    source_type: source.sourceType,
    display_name: source.displayName,
    color: source.color,
    params_json: JSON.stringify(source.params),
    sort_order: source.sortOrder,
  };
}

export function fromRustLogSource(row: RustLogSourceConfig): LogSourceConfig {
  let params: LogSourceParams;
  try {
    params = JSON.parse(row.params_json) as LogSourceParams;
  } catch {
    params = {} as LogSourceParams;
  }
  return {
    id: row.id,
    paneId: row.pane_id,
    sourceType: row.source_type as LogSourceType,
    displayName: row.display_name,
    color: row.color,
    params,
    sortOrder: row.sort_order,
  };
}

/**
 * Generates the shell command string for a given log source configuration.
 * Each source type maps to a specific command with its required and optional parameters.
 */
export function generateCommand(source: LogSourceConfig): string {
  switch (source.sourceType) {
    case 'local_file': {
      const params = source.params as LocalFileParams;
      // -F keeps following the path when the log is rotated.
      return `tail -F ${shellQuotePath(params.filePath)}`;
    }

    case 'docker_container': {
      const params = source.params as DockerContainerParams;
      // Default --tail: without it docker dumps the container's entire log
      // history at full speed, which floods the event pipeline.
      const parts = ['docker', 'logs', '-f', '--tail', String(params.tail ?? 1000)];
      parts.push(shellQuote(params.containerNameOrId));
      return parts.join(' ');
    }

    case 'ssh_remote': {
      const params = source.params as SshRemoteParams;
      const parts = ['ssh'];
      if (params.port != null) {
        parts.push('-p', String(params.port));
      }
      if (params.identityFile != null) {
        parts.push('-i', shellQuotePath(params.identityFile));
      }
      parts.push('--', shellQuote(params.user ? `${params.user}@${params.host}` : params.host));
      // Quoted once for the remote shell and once for the local one.
      parts.push(shellQuote(`tail -f ${shellQuotePath(params.remoteFilePath)}`));
      return parts.join(' ');
    }

    case 'kubernetes_pod': {
      const params = source.params as KubernetesPodParams;
      const parts = ['kubectl', 'logs', '-f', shellQuote(params.podName)];
      if (params.namespace != null) {
        parts.push('-n', shellQuote(params.namespace));
      }
      if (params.containerName != null) {
        parts.push('-c', shellQuote(params.containerName));
      }
      parts.push(`--tail=${params.tail ?? 1000}`);
      return parts.join(' ');
    }

    case 'systemd_journal': {
      const params = source.params as SystemdJournalParams;
      const parts = ['journalctl', '-f', '-u', shellQuote(params.unitName)];
      if (params.lines != null) {
        parts.push(`--lines=${params.lines}`);
      }
      return parts.join(' ');
    }

    case 'custom_command': {
      const params = source.params as CustomCommandParams;
      return params.command;
    }

    default: {
      const _exhaustive: never = source.sourceType;
      throw new Error(`Unknown source type: ${_exhaustive}`);
    }
  }
}

/**
 * Generates the pane ID of a log source's PTY process: `log_{dashboardPaneId}_{sourceId}`.
 * The backend gives PTYs with the `log_` prefix a buffer that drops its oldest output.
 */
export function getSyntheticPaneId(dashboardPaneId: string, sourceId: string): string {
  return `log_${dashboardPaneId}_${sourceId}`;
}
