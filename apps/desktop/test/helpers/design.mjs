// The design library the workbench draws with, as the workbench installs it, so a journey finds
// the library's parts by the names the library gives them rather than by literals (#670).
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const workbench = createRequire(
  new URL('../../../workbench/package.json', import.meta.url),
);

/** A component's markup module, such as `diff` for DIFF_PARTS. */
export function designComponent(name) {
  return import(
    pathToFileURL(workbench.resolve(`circle-design/components/${name}`)).href
  );
}
