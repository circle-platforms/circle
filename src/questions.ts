import { collect, type SecretRequest } from './secret_prompt.js';
import { Sandbox } from './sandbox.js';
import { isRecord } from './settings.js';
export interface QuestionOption {
  label: string;
  description: string;
}
export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiple: boolean;
  custom: boolean;
  /**
   * The question is shown whole, however long: what it lists is what the answer decides. Set
   * by Circle for a question of its own; the model's questions are folded past a few lines.
   */
  whole?: boolean;
}
export interface QuestionHooks {
  ask?: (
    args: { questions: Question[] },
    signal: AbortSignal,
  ) => Promise<string>;
  secret?: (request: SecretRequest, signal: AbortSignal) => Promise<void>;
  /**
   * Keeps an answer as a Circle variable named by the question's `key`, written %KEY%
   * afterwards, as a path or an address the next steps use again.
   */
  keep?: (name: string, value: string) => void;
}
export function panelQuestion(value: Record<string, unknown>): Question {
  const raw = value.options ?? value.choices ?? [];
  const options: QuestionOption[] = [];
  if (Array.isArray(raw))
    for (const option of raw) {
      const label = isRecord(option)
        ? String(option.label || option.text || '').trim()
        : String(option).trim();
      if (label)
        options.push({
          label,
          description: isRecord(option) ? String(option.description || '') : '',
        });
    }
  // A question whose answer is kept says under what name
  const key = typeof value.key === 'string' ? value.key.trim() : '';
  const header = String(value.header || '').trim();
  return {
    question:
      String(value.question || value.prompt || '').trim() || '(empty question)',
    header: key ? (header ? `${header} → %${key}%` : `%${key}%`) : header,
    options,
    multiple: Boolean(value.multiple || value.multiSelect),
    custom: value.custom !== false || !options.length,
  };
}
export async function askQuestions(
  home: string,
  sandbox: Sandbox,
  raw: Record<string, unknown>,
  signal: AbortSignal,
  hooks: QuestionHooks = {},
  timeoutMs = 600000,
): Promise<string> {
  if (
    !Array.isArray(raw.questions) ||
    !raw.questions.length ||
    !raw.questions.every(isRecord)
  )
    throw new Error('questions list must contain objects');
  const plain = raw.questions.filter((question) => !question.secret);
  const secret = raw.questions.filter((question) => question.secret);
  const lines: string[] = [];
  if (plain.length) {
    const questions = plain.map(panelQuestion);
    if (hooks.ask) {
      const reply = await hooks.ask({ questions }, signal);
      signal.throwIfAborted();
      let decoded: unknown;
      try {
        decoded = JSON.parse(reply);
      } catch {
        decoded = undefined;
      }
      const values = Array.isArray(decoded)
        ? decoded
        : isRecord(decoded) && Array.isArray(decoded.answers)
          ? decoded.answers
          : undefined;
      if (!values)
        lines.push(
          'The user closed the question panel without answering. Do not assume an answer: ask again in chat if needed.',
        );
      else {
        // An answer to a question with a key is kept as a variable, for %KEY%
        const kept: string[] = [];
        plain.forEach((question, index) => {
          const key =
            typeof question.key === 'string' ? question.key.trim() : '';
          const answer = Array.isArray(values[index])
            ? values[index][0]
            : values[index];
          if (!key || typeof answer !== 'string' || !answer.trim()) return;
          try {
            if (!hooks.keep) throw new Error('variables cannot be kept here');
            hooks.keep(key, answer.trim());
            kept.push(
              `${key} = ${JSON.stringify(answer.trim())} — kept as a Circle variable; write %${key}% where it is needed`,
            );
          } catch (error) {
            kept.push(
              `${key} was not kept: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        });
        if (kept.length) lines.push('VARIABLES — ' + kept.join('\n'));
        lines.push(
          'The user answered in the question panel (an empty answer means the user left it unanswered):\n' +
            JSON.stringify(
              questions.map((question, index) => ({
                question: question.question,
                answer: Array.isArray(values[index])
                  ? values[index].map(String)
                  : typeof values[index] === 'string'
                    ? [values[index]]
                    : [],
              })),
              null,
              2,
            ),
        );
      }
    } else
      lines.push(
        'USER_QUESTIONS — present these to the user and wait for answers before continuing irreversible work:\n\n' +
          questions
            .map(
              (question, index) =>
                `${index + 1}. ${question.question}\n${question.options.map((option) => '   - ' + option.label).join('\n')}${question.multiple ? '\n   (multiple selections allowed)' : ''}`,
            )
            .join('\n\n') +
          '\n\nAfter the user answers in chat, continue with their choices. Do not invent answers.',
      );
  }
  if (secret.length) {
    const requests = secret.map((question) => {
      // Without a target file the value is kept as a Circle secret, used as %KEY%
      const target =
        typeof question.target_file === 'string'
          ? question.target_file.trim()
          : '';
      return {
        question: String(question.question || '').trim(),
        key: String(question.key || '').trim(),
        target_file: target ? sandbox.resolvePath(target) : '',
      };
    });
    try {
      const confirmations = await collect(
        home,
        requests,
        signal,
        hooks.secret,
        timeoutMs,
      );
      lines.push(
        'SECRET_QUESTIONS — collected via masked input, values never entered this conversation:\n' +
          confirmations.join('\n'),
      );
    } catch (error) {
      signal.throwIfAborted();
      lines.push(
        `SECRET_QUESTIONS — the secret was not collected (${error instanceof Error ? error.message : String(error)}). ` +
          // Without a target file there is no file to point the user to
          (requests.some((request) => request.target_file)
            ? 'Ask the user to enter the credential in the target file themselves, never in chat.'
            : 'Ask again with the question tool when the user is ready, or ask them to save it as a Circle secret themselves; never ask for it in chat.'),
      );
    }
  }
  return lines.join('\n\n');
}
export const QUESTION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          prompt: { type: 'string' },
          header: { type: 'string' },
          options: {
            type: 'array',
            items: {
              anyOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    text: { type: 'string' },
                    description: { type: 'string' },
                  },
                },
              ],
            },
          },
          choices: { type: 'array' },
          multiple: { type: 'boolean' },
          multiSelect: { type: 'boolean' },
          custom: { type: 'boolean' },
          secret: { type: 'boolean' },
          key: { type: 'string' },
          target_file: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  },
  required: ['questions'],
  additionalProperties: false,
};
