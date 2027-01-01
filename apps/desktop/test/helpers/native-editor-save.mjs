import { readFile } from 'node:fs/promises';
import { patience } from './patience.mjs';

// For `written`: true when the file holds exactly this text, and what it holds
// when it does not.
export const holds = (path, text) => async () => {
  const disk = await readFile(path, 'utf8');
  if (disk === text) return true;
  let same = 0;
  while (disk[same] === text[same]) same++;
  return { same, characters: disk.length, expected: text.length, disk };
};

// Saves the open Monaco editor with the platform shortcut and waits until
// `written()` is true of the disk and the editor has finished saving. The
// disk can change before the save response arrives. A shortcut reaches Monaco
// only through its focused textarea, and a loaded Windows runner can drop a
// key press, so focus comes first, and the key is pressed again only while
// nothing is saving and the edit is still unsaved.
// `scope` is the part of the page holding the editor, its save button and
// its state, when more than one file view may be on the page.
export async function saveWithShortcut(
  page,
  modifier,
  written,
  label,
  scope = page,
) {
  const editor = scope.locator('.native-code-editor').first();
  // One action changes its accessible name while it is pending; keep observing it.
  const saveButton = scope.getByRole('button', {
    name: /^(?:save|saving file)$/,
  });
  const unsaved = scope.getByText('unsaved changes', { exact: true });
  const saved = scope.getByText('all changes saved', { exact: true });
  const deadline = Date.now() + patience(15000);
  let pending = false;
  let presses = 0;
  while (Date.now() < deadline) {
    if (!pending) {
      if (
        !(await editor.evaluate((node) =>
          node.contains(document.activeElement),
        ))
      )
        await editor.locator('.view-lines').first().click();
      await page.keyboard.press(`${modifier}+s`);
      presses++;
    }
    const pressed = Date.now() + patience(3000);
    while (Date.now() < pressed) {
      if (
        (await written()) === true &&
        (await saved.isVisible()) &&
        (await saveButton.isEnabled())
      )
        return;
      await page.waitForTimeout(50);
    }
    // Still saving, or saved with other bytes: wait; never press again.
    pending = !((await saveButton.isEnabled()) && (await unsaved.isVisible()));
  }
  // Whether the key presses were lost (the edit still unsaved, nothing saving), a save
  // started and did not finish, other bytes were saved, or the editor does not say that
  // it saved (#229)
  const state = {
    presses,
    focused: await editor
      .evaluate((node) => node.contains(document.activeElement))
      .catch(() => null),
    saveEnabled: await saveButton.isEnabled().catch(() => null),
    unsaved: await unsaved.isVisible().catch(() => null),
    saved: await saved.isVisible().catch(() => null),
    says: await scope
      .locator('.file-view-state, [role="alert"]')
      .allInnerTexts()
      .catch(() => null),
    written: await written().catch(String),
  };
  throw Error(
    'native editor timed out: ' + label + ' ' + JSON.stringify(state),
  );
}
