export type ProjectSetupValues = { deadline_date?: string | null; work_expectations?: string | null };
type Key = keyof ProjectSetupValues;
const keys = ['deadline_date', 'work_expectations'] as const;
const own = (object: object, key: Key) => Object.prototype.hasOwnProperty.call(object, key);
const invalid = (message: string) => Object.assign(new Error(message), {status: 400});

function normalize(key: Key, input: unknown): string | null {
  if (input === null || input === '') return null;
  if (typeof input !== 'string') throw invalid('Invalid project ' + key);
  if (key === 'work_expectations') {
    const text = input.trim();
    if (text.includes('\0') || [...text].length > 2000) throw invalid('Invalid project work_expectations');
    return text || null;
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  if (!date || date[0] !== input) throw invalid('Invalid project deadline_date');
  const year = Number(date[1]), month = Number(date[2]), day = Number(date[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > (days[month - 1] ?? 0)) {
    throw invalid('Invalid project deadline_date');
  }
  return input;
}

export function parseProjectSetup(input: unknown): ProjectSetupValues {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('Invalid project settings');
  const body = input as Record<Key, unknown>;
  const fields: ProjectSetupValues = {};
  for (const key of keys) if (own(body, key)) fields[key] = normalize(key, body[key]);
  return fields;
}

export function parseProjectSetupChanges(input: unknown, expectedInput: unknown) {
  const changes = parseProjectSetup(input);
  if (keys.every(key => !own(changes, key))) return {changes, expected: {} as ProjectSetupValues};
  const expected = parseProjectSetup(expectedInput);
  if (keys.some(key => own(changes, key) !== own(expected, key))) {
    throw invalid('Project changes need matching previous values');
  }
  return {changes, expected};
}
