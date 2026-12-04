// What a person decided for one project and Circle keeps in settings.json under that project's
// folder, beside the answers for its `.mcp.json` servers (mcp_config.ts).
import { isRecord } from './settings.js';
import { projectKey, projectSettings } from './mcp_config.js';

/**
 * Whether this project's instruction files may import files from outside the project folder:
 * true or false as the person answered, nothing when they have not been asked or did not say.
 */
export function externalImportsChoice(
  settings: Record<string, unknown>,
  workspace: string,
): boolean | undefined {
  const value = projectSettings(settings, workspace).externalInstructionImports;
  return typeof value === 'boolean' ? value : undefined;
}

/** Writes that answer into `settings`, as saveSettingsChange takes it. */
export function recordExternalImports(
  settings: Record<string, unknown>,
  workspace: string,
  allowed: boolean,
): void {
  const projects = isRecord(settings.projects) ? { ...settings.projects } : {};
  const normalized = projectKey(workspace);
  // The entry the project already has, under whatever spelling of its folder
  const key =
    Object.keys(projects).find((folder) => {
      try {
        return projectKey(folder) === normalized;
      } catch {
        return false;
      }
    }) ?? normalized;
  projects[key] = {
    ...projectSettings(settings, workspace),
    externalInstructionImports: allowed,
  };
  settings.projects = projects;
}
