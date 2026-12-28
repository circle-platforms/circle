const FRONT_MATTER =
  /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/**
 * A document with its YAML front matter as a code block. Markdown knows no front matter: it
 * reads the closing `---` as the underline of a heading and makes one of all the lines above it.
 */
export function frontMatterAsCode(text: string): string {
  const match = FRONT_MATTER.exec(text);
  if (!match) return text;
  const body = text.slice(match[0].length);
  return match[1]?.trim() ? `~~~yaml\n${match[1]}\n~~~\n\n${body}` : body;
}

/**
 * A skill's instructions as its author wrote them, for a person to read: without the tags and
 * the closing note the model gets around them (loadSkillBody in src/skills.ts), and without the
 * front matter, whose name and description the page shows itself.
 */
export function skillInstructions(content: string): string {
  return content
    .replace(/^<skill_content name="[^"]*">\n/, '')
    .replace(
      /\n\nBase directory for this skill: [^\n]*\n[^\n]*\n<\/skill_content>$/,
      '',
    )
    .replace(FRONT_MATTER, '');
}
